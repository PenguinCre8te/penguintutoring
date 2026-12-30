import { DurableObject } from 'cloudflare:workers';
import { imageFormat } from '../../server/src/adapters/image-format';
import type { Whiteboard, SessionState, ClientMessage } from '../../shared/index';

interface Env {
  HUB: DurableObjectNamespace<PenguinHub>;
  ASSETS: Fetcher;
  STUN_URL?: string;
  TURN_URL?: string;
  TURN_USERNAME?: string;
  TURN_CREDENTIAL?: string;
}
type Attachment = { sessionId?: string; role?: 'teacher' | 'student'; authorId?: string };
const json = (value: unknown, status = 200) => Response.json(value, { status });
const notFound = () => json({error:'Not found'}, 404);
const asHex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const page = () => ({id:crypto.randomUUID(), title:'Page 1', images:[], strokes:[]});

// One SQLite-backed object owns the documents, rooms, and content-addressed blobs.
// WebSocket attachments survive hibernation, so active rooms do not require an in-memory map.
export class PenguinHub extends DurableObject<Env> {
  private sql: SqlStorage;
  private key: Promise<CryptoKey>;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS boards (id TEXT PRIMARY KEY, owner TEXT NOT NULL, data TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS board_chunks (id TEXT NOT NULL, part INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(id, part))');
    this.sql.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, owner TEXT NOT NULL, data TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS assets (name TEXT PRIMARY KEY, size INTEGER NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS asset_chunks (name TEXT NOT NULL, part INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(name, part))');
    let secret = this.sql.exec<{value:string}>("SELECT value FROM settings WHERE key = 'secret'").toArray()[0]?.value;
    if (!secret) { secret = asHex(crypto.getRandomValues(new Uint8Array(32))); this.sql.exec("INSERT INTO settings VALUES ('secret', ?)", secret); }
    this.key = crypto.subtle.importKey('raw', new TextEncoder().encode(secret), {name:'HMAC',hash:'SHA-256'}, false, ['sign','verify']);
  }
  private async sign(id: string) { return id+'.'+asHex(new Uint8Array(await crypto.subtle.sign('HMAC',await this.key,new TextEncoder().encode(id)))); }
  private async verify(token?: string | null) {
    if (!token) return undefined;
    const match = /^([a-f0-9-]{36})\.([a-f0-9]{64})$/.exec(token);
    if (!match) return undefined;
    const signature = Uint8Array.from(match[2].match(/../g)!, x=>parseInt(x,16));
    return await crypto.subtle.verify('HMAC',await this.key,signature,new TextEncoder().encode(match[1])) ? match[1] : undefined;
  }
  private owner(request: Request) { return this.verify(request.headers.get('Authorization')?.replace(/^Bearer /,'')); }
  private board(id: string): Whiteboard | undefined {
    const row=this.sql.exec<{data:string}>('SELECT data FROM boards WHERE id = ?',id).toArray()[0];if(!row)return undefined;
    if(row.data)return JSON.parse(row.data);
    const chunks=this.sql.exec<{data:ArrayBuffer}>('SELECT data FROM board_chunks WHERE id = ? ORDER BY part',id).toArray();
    const bytes=new Uint8Array(chunks.reduce((total,chunk)=>total+chunk.data.byteLength,0));let offset=0;
    for(const chunk of chunks){bytes.set(new Uint8Array(chunk.data),offset);offset+=chunk.data.byteLength;}
    return JSON.parse(new TextDecoder().decode(bytes));
  }
  private putBoard(board: Whiteboard) {
    board.updatedAt=new Date().toISOString();const bytes=new TextEncoder().encode(JSON.stringify(board));
    this.ctx.storage.transactionSync(()=>{this.sql.exec('INSERT OR REPLACE INTO boards VALUES (?, ?, ?)',board.id,board.ownerId,'');this.sql.exec('DELETE FROM board_chunks WHERE id = ?',board.id);for(let i=0;i<bytes.length;i+=256*1024)this.sql.exec('INSERT INTO board_chunks VALUES (?, ?, ?)',board.id,i/(256*1024),bytes.slice(i,i+256*1024).buffer);});
  }
  private clone(board: Whiteboard) { const copy=structuredClone(board);copy.id=crypto.randomUUID();copy.title+=' (copy)';copy.createdAt=copy.updatedAt=new Date().toISOString();for(const p of copy.pages){p.id=crypto.randomUUID();for(const image of p.images)image.id=crypto.randomUUID();for(const stroke of p.strokes)stroke.id=crypto.randomUUID();}this.putBoard(copy);return copy; }
  private session(id: string): SessionState | undefined { const row=this.sql.exec<{data:string}>('SELECT data FROM sessions WHERE id = ?',id).toArray()[0];return row&&JSON.parse(row.data); }
  private putSession(session: SessionState) { this.sql.exec('INSERT OR REPLACE INTO sessions VALUES (?, ?, ?)',session.id,session.ownerId,JSON.stringify(session)); }
  private peers(room: string) { return this.ctx.getWebSockets().filter(ws=>(ws.deserializeAttachment() as Attachment | null)?.sessionId===room); }
  private send(ws: WebSocket, message: unknown) { try { ws.send(JSON.stringify(message)); } catch { /* Disconnected clients are cleaned up by the runtime. */ } }
  private broadcast(room: string, message: unknown, except?: WebSocket) { for(const ws of this.peers(room))if(ws!==except)this.send(ws,message); }
  private teacherPresent(room: string) { return this.peers(room).some(ws=>(ws.deserializeAttachment() as Attachment).role==='teacher' && ws.readyState===WebSocket.OPEN); }
  private snapshot(session: SessionState, ws: WebSocket) { const peer=ws.deserializeAttachment() as Attachment;if(peer.role==='student'&&!this.teacherPresent(session.id))return;const board=this.board(session.whiteboardId);if(board)this.send(ws,{type:'snapshot',session,board,authorId:peer.authorId,role:peer.role}); }
  private refresh(session: SessionState) { for(const ws of this.peers(session.id))this.snapshot(session,ws); }

  async fetch(request: Request): Promise<Response> {
    const url=new URL(request.url),path=url.pathname,method=request.method;
    if(path==='/ws') {
      if(request.headers.get('Upgrade')?.toLowerCase()!=='websocket')return new Response('Expected WebSocket',{status:426});
      const pair=new WebSocketPair();this.ctx.acceptWebSocket(pair[1]);pair[1].serializeAttachment({} satisfies Attachment);
      return new Response(null,{status:101,webSocket:pair[0]});
    }
    if(path==='/api/identity'&&method==='POST')return json({token:await this.sign(crypto.randomUUID())});
    if(path==='/api/config'&&method==='GET')return json({iceServers:[{urls:this.env.STUN_URL||'stun:stun.l.google.com:19302'},...(this.env.TURN_URL?[{urls:this.env.TURN_URL,username:this.env.TURN_USERNAME,credential:this.env.TURN_CREDENTIAL}]:[])]});
    const asset=/^\/api\/assets\/([a-f0-9]{64}\.(?:webp|png|jpg))$/.exec(path);
    if(asset&&method==='GET') {
      const info=this.sql.exec<{size:number}>('SELECT size FROM assets WHERE name = ?',asset[1]).toArray()[0];if(!info)return notFound();
      const bytes=new Uint8Array(info.size);let offset=0;
      for(const row of this.sql.exec<{data:ArrayBuffer}>('SELECT data FROM asset_chunks WHERE name = ? ORDER BY part',asset[1])){const chunk=new Uint8Array(row.data);bytes.set(chunk,offset);offset+=chunk.length;}
      if(offset!==info.size)return new Response('Asset incomplete',{status:500});
      const type=asset[1].endsWith('.png')?'image/png':asset[1].endsWith('.jpg')?'image/jpeg':'image/webp';
      return new Response(bytes,{headers:{'Content-Type':type,'Cache-Control':'public, max-age=31536000, immutable','X-Content-Type-Options':'nosniff'}});
    }
    const owner=await this.owner(request);if(!owner)return json({error:'Unauthorized'},401);
    if(path==='/api/assets'&&method==='POST') {
      const length=Number(request.headers.get('Content-Length')||0);if(length>15_000_000)return json({error:'Asset too large'},413);
      const bytes=new Uint8Array(await request.arrayBuffer());if(bytes.length>15_000_000)return json({error:'Asset too large'},413);
      const format=imageFormat(bytes);if(!format)return json({error:'Expected a PNG, JPEG or WebP image'},400);
      const name=asHex(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)))+'.'+format;
      if(!this.sql.exec('SELECT name FROM assets WHERE name = ?',name).toArray().length){
        this.ctx.storage.transactionSync(()=>{this.sql.exec('INSERT INTO assets VALUES (?, ?)',name,bytes.length);for(let i=0;i<bytes.length;i+=256*1024)this.sql.exec('INSERT INTO asset_chunks VALUES (?, ?, ?)',name,i/(256*1024),bytes.slice(i,i+256*1024).buffer);});
      }
      return json({asset:name});
    }
    if(path==='/api/boards'&&method==='GET')return json(this.sql.exec<{id:string}>('SELECT id FROM boards WHERE owner = ?',owner).toArray().map(row=>this.board(row.id)));
    if(path==='/api/boards'&&method==='POST') {
      const body=await request.json().catch(()=>({})) as {title?:unknown};const now=new Date().toISOString();
      const board:Whiteboard={id:crypto.randomUUID(),ownerId:owner,title:typeof body.title==='string'?body.title.slice(0,200):'Untitled whiteboard',pages:[page()],createdAt:now,updatedAt:now};this.putBoard(board);return json(board);
    }
    const boardRoute=/^\/api\/boards\/([^/]+)(\/clone)?$/.exec(path);
    if(boardRoute) {
      const board=this.board(boardRoute[1]);if(!board||board.ownerId!==owner)return notFound();
      if(boardRoute[2]&&method==='POST')return json(this.clone(board));
      if(!boardRoute[2]&&method==='GET')return json(board);
      if(!boardRoute[2]&&method==='DELETE'){this.ctx.storage.transactionSync(()=>{this.sql.exec('DELETE FROM boards WHERE id = ?',board.id);this.sql.exec('DELETE FROM board_chunks WHERE id = ?',board.id);});return json({ok:true});}
      if(!boardRoute[2]&&method==='PUT'){const incoming=await request.json() as Whiteboard;if(!Array.isArray(incoming.pages)||!incoming.pages.length)return json({error:'A board needs a page'},400);const updated={...incoming,id:board.id,ownerId:board.ownerId,createdAt:board.createdAt};this.putBoard(updated);return json(updated);}
      return notFound();
    }
    if(path==='/api/sessions'&&method==='GET')return json(this.sql.exec<{data:string}>('SELECT data FROM sessions WHERE owner = ?',owner).toArray().map(row=>JSON.parse(row.data) as SessionState).filter(s=>s.scheduledAt).sort((a,b)=>a.scheduledAt!.localeCompare(b.scheduledAt!)));
    if(path==='/api/sessions'&&method==='POST') {
      const body=await request.json() as {whiteboardId:string;duplicate?:boolean;scheduledAt?:string;title?:string};let board=this.board(body.whiteboardId);if(!board||board.ownerId!==owner)return notFound();
      if(body.scheduledAt&&(typeof body.scheduledAt!=='string'||!Number.isFinite(Date.parse(body.scheduledAt))))return json({error:'Invalid date'},400);if(body.duplicate)board=this.clone(board);
      const session:SessionState={id:crypto.randomUUID(),ownerId:owner,whiteboardId:board.id,activePageId:board.pages[0].id,...(body.scheduledAt?{scheduledAt:new Date(body.scheduledAt).toISOString(),title:typeof body.title==='string'?body.title.trim().slice(0,120)||'Lesson':'Lesson'}:{})};this.putSession(session);return json(session);
    }
    const sessionRoute=/^\/api\/sessions\/([^/]+)$/.exec(path);
    if(sessionRoute) {
      const session=this.session(sessionRoute[1]);if(!session||session.ownerId!==owner)return notFound();
      if(method==='PATCH'){const body=await request.json() as {scheduledAt?:unknown;title?:unknown};if(typeof body.scheduledAt!=='string'||!Number.isFinite(Date.parse(body.scheduledAt)))return json({error:'Invalid date'},400);session.scheduledAt=new Date(body.scheduledAt).toISOString();if(typeof body.title==='string')session.title=body.title.trim().slice(0,120)||'Lesson';this.putSession(session);return json(session);}
      if(method==='DELETE'){this.sql.exec('DELETE FROM sessions WHERE id = ?',session.id);for(const ws of this.peers(session.id))ws.close(4004,'Room cancelled');return json({ok:true});}
    }
    return notFound();
  }
  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    try {
      const msg=JSON.parse(typeof raw==='string'?raw:new TextDecoder().decode(raw));let peer=ws.deserializeAttachment() as Attachment;
      if(!peer.sessionId) {
        if(msg.type!=='join'||typeof msg.sessionId!=='string'){ws.close(4000,'Invalid join');return;}
        const session=this.session(msg.sessionId);if(!session||!this.board(session.whiteboardId)){ws.close(4004,'Room not found');return;}
        const role=await this.verify(msg.token)===session.ownerId?'teacher':'student';const peers=this.peers(session.id);
        if(peers.some(other=>(other.deserializeAttachment() as Attachment).role===role)){ws.close(4003,'Role already occupied');return;}
        peer={sessionId:session.id,role,authorId:role==='teacher'?session.ownerId:'student'};ws.serializeAttachment(peer);
        if(role==='student'&&!this.teacherPresent(session.id)){this.send(ws,{type:'waiting'});return;}
        this.snapshot(session,ws);if(role==='teacher')for(const other of peers)if((other.deserializeAttachment() as Attachment).role==='student')this.snapshot(session,other);
        if(peers.length)this.send(ws,{type:'peer-joined',role:role==='teacher'?'student':'teacher'});this.broadcast(session.id,{type:'peer-joined',role},ws);return;
      }
      const session=this.session(peer.sessionId);if(!session){ws.close(4004,'Room cancelled');return;}if(peer.role==='student'&&!this.teacherPresent(session.id))return;
      const m=msg as ClientMessage,board=this.board(session.whiteboardId),active=board?.pages.find(p=>p.id===session.activePageId);if(!board||!active)return;
      if(m.type==='signal'){this.broadcast(session.id,m,ws);return;}
      if(m.type==='cursor'||m.type==='laser'||m.type==='live'){if(m.pageId===session.activePageId)this.broadcast(session.id,m,ws);return;}
      if(m.type==='stroke'&&m.pageId===active.id&&m.stroke&&Array.isArray(m.stroke.points)){m.stroke.authorId=peer.authorId!;active.strokes.push(m.stroke);this.putBoard(board);this.broadcast(session.id,{type:'stroke',pageId:active.id,stroke:m.stroke},ws);}
      else if(m.type==='erase'&&m.pageId===active.id){active.strokes=active.strokes.filter(s=>s.id!==m.strokeId);this.putBoard(board);this.refresh(session);}
      else if(m.type==='undo'&&m.pageId===active.id){const i=active.strokes.findLastIndex(s=>s.authorId===peer.authorId);if(i>=0)active.strokes.splice(i,1);this.putBoard(board);this.refresh(session);}
      else if(m.type==='page'&&peer.role==='teacher'&&board.pages.some(p=>p.id===m.pageId)){session.activePageId=m.pageId;this.putSession(session);this.refresh(session);}
      else if(m.type==='board'&&peer.role==='teacher'&&m.board.id===board.id&&Array.isArray(m.board.pages)&&m.board.pages.length&&m.board.pages.some(p=>p.id===m.activePageId)){m.board.ownerId=board.ownerId;m.board.createdAt=board.createdAt;this.putBoard(m.board);session.activePageId=m.activePageId;this.putSession(session);this.refresh(session);}
      else if(m.type==='attach'&&peer.role==='teacher'){let next=this.board(m.whiteboardId);if(!next||next.ownerId!==session.ownerId)return;if(m.duplicate)next=this.clone(next);session.whiteboardId=next.id;session.activePageId=next.pages[0].id;this.putSession(session);this.refresh(session);}
    } catch { /* Malformed messages do not affect other clients. */ }
  }
  async webSocketClose(ws: WebSocket) { const peer=ws.deserializeAttachment() as Attachment;if(!peer?.sessionId)return;this.broadcast(peer.sessionId,{type:'peer-left'},ws);if(peer.role==='teacher')this.broadcast(peer.sessionId,{type:'waiting'},ws); }
  async webSocketError(ws: WebSocket) { try { ws.close(1011,'WebSocket error'); } catch { /* Already closed. */ } }
}
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path=new URL(request.url).pathname;
    if(path.startsWith('/api/')||path==='/ws')return env.HUB.get(env.HUB.idFromName('penguin-tutoring')).fetch(request);
    return env.ASSETS.fetch(request);
  }
};

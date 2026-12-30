import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { WebSocketServer, WebSocket } from 'ws';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
process.chdir(fileURLToPath(new URL('../../', import.meta.url))); 
import { SQLiteStore } from './adapters/sqlite';
import { DiskBlobStore } from './adapters/disk';
import { imageFormat } from './adapters/image-format';
import type { RoomCoordinator } from './adapters/interfaces';
import type { Whiteboard, SessionState, ClientMessage } from '@penguin/shared';
const data = process.env.DATA_DIR || './data'; mkdirSync(data, {recursive:true});
const secretPath = join(data, 'secret'); if (!existsSync(secretPath)) writeFileSync(secretPath, randomUUID() + randomUUID(), {mode:0o600});
const secret = process.env.AUTH_SECRET || readFileSync(secretPath, 'utf8');
const sign = (id: string) => `${id}.${createHmac('sha256', secret).update(id).digest('hex')}`;
function verify(token?: string) { if (!token) return undefined; const [id, sig] = token.split('.'); if (!id || !sig || !/^[a-f0-9-]{36}$/.test(id)) return undefined; const expected = sign(id).split('.')[1]; return sig.length === expected.length && timingSafeEqual(Buffer.from(sig), Buffer.from(expected)) ? id : undefined; }
const store = new SQLiteStore(join(data, 'penguin.sqlite')); const blobs = new DiskBlobStore(join(data, 'assets'));
const app = new Hono();
const owner = (header?: string) => verify(header?.replace(/^Bearer /, ''));
const page = () => ({id:randomUUID(), title:'Page 1', images:[], strokes:[]});
function makeBoard(ownerId: string, title = 'Untitled whiteboard'): Whiteboard { const now = new Date().toISOString(); return {id:randomUUID(), ownerId, title, pages:[page()], createdAt:now, updatedAt:now}; }
app.post('/api/identity', c => c.json({token:sign(randomUUID())}));
app.get('/api/config', c => c.json({iceServers:[{urls:process.env.STUN_URL || 'stun:stun.l.google.com:19302'}, ...(process.env.TURN_URL ? [{urls:process.env.TURN_URL, username:process.env.TURN_USERNAME, credential:process.env.TURN_CREDENTIAL}] : [])]}));
app.use('/api/boards/*', async (c, next) => { if (!owner(c.req.header('authorization'))) return c.json({error:'Unauthorized'}, 401); await next(); });
app.use('/api/boards', async (c, next) => { if (!owner(c.req.header('authorization'))) return c.json({error:'Unauthorized'}, 401); await next(); });
app.get('/api/boards', c => c.json(store.list(owner(c.req.header('authorization'))!)));
app.post('/api/boards', async c => { const body = await c.req.json().catch(() => ({})); const board = makeBoard(owner(c.req.header('authorization'))!, typeof body.title === 'string' ? body.title.slice(0,200) : undefined); store.put(board); return c.json(board); });
app.get('/api/boards/:id', c => { const board = store.get(c.req.param('id')); return board?.ownerId === owner(c.req.header('authorization')) ? c.json(board) : c.json({error:'Not found'},404); });
app.put('/api/boards/:id', async c => { const old = store.get(c.req.param('id')); if (!old || old.ownerId !== owner(c.req.header('authorization'))) return c.json({error:'Not found'},404); const incoming = await c.req.json() as Whiteboard; if (!Array.isArray(incoming.pages) || !incoming.pages.length) return c.json({error:'A board needs a page'},400); const board = {...incoming, id:old.id, ownerId:old.ownerId, createdAt:old.createdAt}; store.put(board); return c.json(board); });
app.delete('/api/boards/:id', c => { const board = store.get(c.req.param('id')); if (!board || board.ownerId !== owner(c.req.header('authorization'))) return c.json({error:'Not found'},404); store.delete(board.id); return c.json({ok:true}); });
app.post('/api/boards/:id/clone', c => { const board = store.get(c.req.param('id')); if (!board || board.ownerId !== owner(c.req.header('authorization'))) return c.json({error:'Not found'},404); return c.json(store.clone(board)); });
app.post('/api/assets', async c => { if (!owner(c.req.header('authorization'))) return c.json({error:'Unauthorized'},401); const bytes = new Uint8Array(await c.req.arrayBuffer()); if (bytes.length > 15_000_000) return c.json({error:'Asset too large'},413); const format = imageFormat(bytes); if (!format) return c.json({error:'Expected a PNG, JPEG or WebP image'},400); return c.json({asset:await blobs.put(bytes,format)}); });
app.get('/api/assets/:name', async c => { const name = c.req.param('name'); const bytes = await blobs.get(name); if (!bytes) return c.notFound(); const type = name.endsWith('.png') ? 'image/png' : name.endsWith('.jpg') ? 'image/jpeg' : 'image/webp'; return new Response(bytes as BodyInit, {headers:{'Content-Type':type,'Cache-Control':'public, max-age=31536000, immutable','X-Content-Type-Options':'nosniff'}}); });
app.get('/api/sessions', c => { const id=owner(c.req.header('authorization')); if(!id)return c.json({error:'Unauthorized'},401); return c.json(store.listSessions(id).filter(s=>s.scheduledAt).sort((a,b)=>a.scheduledAt!.localeCompare(b.scheduledAt!))); });
app.post('/api/sessions', async c => { const id = owner(c.req.header('authorization')); if (!id) return c.json({error:'Unauthorized'},401); const body = await c.req.json(); let board = store.get(body.whiteboardId); if (!board || board.ownerId !== id) return c.json({error:'Not found'},404); if(body.scheduledAt && (typeof body.scheduledAt!=='string'||!Number.isFinite(Date.parse(body.scheduledAt))))return c.json({error:'Invalid date'},400); if (body.duplicate) board = store.clone(board); const session: SessionState = {id:randomUUID(),ownerId:id,whiteboardId:board.id,activePageId:board.pages[0].id,...(body.scheduledAt?{scheduledAt:new Date(body.scheduledAt).toISOString(),title:typeof body.title==='string'?body.title.trim().slice(0,120)||'Lesson':'Lesson'}:{})}; store.putSession(session); return c.json(session); });
app.patch('/api/sessions/:id', async c => { const id=owner(c.req.header('authorization')),session=store.getSession(c.req.param('id')); if(!id||session?.ownerId!==id)return c.json({error:'Not found'},404); const body=await c.req.json(); if(typeof body.scheduledAt!=='string'||!Number.isFinite(Date.parse(body.scheduledAt)))return c.json({error:'Invalid date'},400); session.scheduledAt=new Date(body.scheduledAt).toISOString(); if(typeof body.title==='string')session.title=body.title.trim().slice(0,120)||'Lesson'; store.putSession(session); return c.json(session); });
app.delete('/api/sessions/:id', c => { const id=owner(c.req.header('authorization')),session=store.getSession(c.req.param('id')); if(!id||session?.ownerId!==id)return c.json({error:'Not found'},404); store.deleteSession(session.id); for(const peer of rooms.get(session.id)||[])peer.ws.close(4004,'Room cancelled'); return c.json({ok:true}); });
app.use('/*', serveStatic({root:'./frontend/dist'})); app.get('*', serveStatic({path:'./frontend/dist/index.html'}));
const server = serve({fetch:app.fetch, port:Number(process.env.PORT || 3000)});
const wss = new WebSocketServer({server: server as Server, path:'/ws'});
type Peer = { ws: WebSocket; role:'teacher'|'student'; authorId:string };
const rooms = new Map<string, Set<Peer>>();
const coordinator: RoomCoordinator = { broadcast(id, msg, except) { for (const peer of rooms.get(id) || []) if (peer !== except && peer.ws.readyState === WebSocket.OPEN) peer.ws.send(JSON.stringify(msg)); } };
function teacherPresent(id: string) { return [...(rooms.get(id) || [])].some(peer=>peer.role==='teacher' && peer.ws.readyState===WebSocket.OPEN); }
function snapshot(session: SessionState, peer: Peer) { if(peer.role==='student' && !teacherPresent(session.id))return; const board = store.get(session.whiteboardId); if (board) peer.ws.send(JSON.stringify({type:'snapshot',session,board,authorId:peer.authorId,role:peer.role})); }
function refresh(session: SessionState) { for (const peer of rooms.get(session.id) || []) snapshot(session, peer); }
wss.on('connection', ws => { let peer: Peer | undefined; let session: SessionState | undefined; const timer = setTimeout(() => ws.close(), 10000);
 ws.on('message', raw => { try { const msg = JSON.parse(raw.toString()); if (!peer) { if (msg.type !== 'join' || typeof msg.sessionId !== 'string') return ws.close(); session = store.getSession(msg.sessionId); if (!session || !store.get(session.whiteboardId)) return ws.close(4004,'Room not found'); const role = verify(msg.token) === session.ownerId ? 'teacher' : 'student'; const peers = rooms.get(session.id) || new Set<Peer>(); if ([...peers].some(p => p.role === role)) return ws.close(4003,'Role already occupied'); peer = {ws,role,authorId: role === 'teacher' ? session.ownerId : 'student'}; peers.add(peer); rooms.set(session.id,peers); clearTimeout(timer); if(role==='student'&&!teacherPresent(session.id)){ws.send(JSON.stringify({type:'waiting'}));return;} snapshot(session,peer); if(role==='teacher')for(const other of peers)if(other.role==='student')snapshot(session,other); if (peers.size > 1) peer.ws.send(JSON.stringify({type:'peer-joined',role: role === 'teacher' ? 'student' : 'teacher'})); coordinator.broadcast(session.id,{type:'peer-joined',role},peer); return; }
 if (!session) return; session=store.getSession(session.id); if(!session)return ws.close(4004,'Room cancelled'); if(peer.role==='student'&&!teacherPresent(session.id))return; const m = msg as ClientMessage; const board = store.get(session.whiteboardId); if (!board) return; const active = board.pages.find(p => p.id === session!.activePageId); if (!active) return;
 if (m.type === 'signal') { coordinator.broadcast(session.id,m,peer); return; }
 if (m.type === 'cursor' || m.type === 'laser' || m.type === 'live') { if (m.pageId === session.activePageId) coordinator.broadcast(session.id,m,peer); return; }
 if (m.type === 'stroke' && m.pageId === active.id && m.stroke && Array.isArray(m.stroke.points)) { m.stroke.authorId = peer.authorId; active.strokes.push(m.stroke); store.put(board); coordinator.broadcast(session.id,{type:'stroke',pageId:active.id,stroke:m.stroke},peer); }
 else if (m.type === 'erase' && m.pageId === active.id) { active.strokes = active.strokes.filter(s => s.id !== m.strokeId); store.put(board); refresh(session); }
 else if (m.type === 'undo' && m.pageId === active.id) { const i = active.strokes.findLastIndex(s => s.authorId === peer!.authorId); if (i >= 0) active.strokes.splice(i,1); store.put(board); refresh(session); }
 else if (m.type === 'page' && peer.role === 'teacher' && board.pages.some(p => p.id === m.pageId)) { session.activePageId = m.pageId; store.putSession(session); refresh(session); }
 else if (m.type === 'board' && peer.role === 'teacher' && m.board.id === board.id && Array.isArray(m.board.pages) && m.board.pages.length && m.board.pages.some(p => p.id === m.activePageId)) { m.board.ownerId = board.ownerId; m.board.createdAt = board.createdAt; store.put(m.board); session.activePageId = m.activePageId; store.putSession(session); refresh(session); }
 else if (m.type === 'attach' && peer.role === 'teacher') { let next = store.get(m.whiteboardId); if (!next || next.ownerId !== session.ownerId) return; if (m.duplicate) next = store.clone(next); session.whiteboardId = next.id; session.activePageId = next.pages[0].id; store.putSession(session); refresh(session); }
 } catch { /* Ignore malformed messages. */ } });
 ws.on('close', () => { clearTimeout(timer); if (peer && session) { rooms.get(session.id)?.delete(peer); coordinator.broadcast(session.id,{type:'peer-left'},peer); if(peer.role==='teacher')coordinator.broadcast(session.id,{type:'waiting'},peer); if(!rooms.get(session.id)?.size)rooms.delete(session.id); } });
});
console.log(`Penguin Tutoring listening on ${process.env.PORT || 3000}`);

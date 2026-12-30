import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {once} from 'node:events';
import WebSocket from 'ws';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {existsSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
const data=await mkdtemp(join(existsSync('/tmp/opencode')?'/tmp/opencode':tmpdir(),'penguin-room-test-'));
const socket=createServer();socket.listen(0,'127.0.0.1');await once(socket,'listening');const port=socket.address().port;await new Promise(resolve=>socket.close(resolve));
const root=dirname(dirname(fileURLToPath(import.meta.url)));
const server=spawn(process.execPath,['--import','tsx','src/index.ts'],{env:{...process.env,DATA_DIR:data,PORT:String(port)},cwd:root,stdio:['ignore','pipe','pipe']});
const base=`http://127.0.0.1:${port}`;
const req=async(path,method='GET',body,token)=>{const res=await fetch(base+path,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const data=await res.json();return {status:res.status,data};};
function connect(room,token){const ws=new WebSocket(`ws://127.0.0.1:${port}/ws`);const queue=[];let wake;ws.on('message',raw=>{queue.push(JSON.parse(raw));if(wake)wake();});ws.on('open',()=>ws.send(JSON.stringify({type:'join',sessionId:room,token})));return {ws,async next(type,timeout=2000){const end=Date.now()+timeout;while(Date.now()<end){const index=queue.findIndex(m=>m.type===type);if(index>=0)return queue.splice(index,1)[0];await new Promise(resolve=>{const timer=setTimeout(resolve,Math.max(1,end-Date.now()));wake=()=>{clearTimeout(timer);wake=null;resolve();};});}throw Error('Timed out waiting for '+type+'; got '+JSON.stringify(queue));},queue};}
try{
 await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Startup timeout')),10000);server.stdout.once('data',()=>{clearTimeout(timer);resolve();});server.once('exit',code=>reject(Error('Server exited '+code)));});
 const guest=(await req('/api/identity','POST')).data.token;
 const board=(await req('/api/boards','POST',{title:'Existing'},guest)).data;
 const token=guest;assert.equal((await req('/api/boards','GET',null,token)).data[0].id,board.id);
 const scheduled=(await req('/api/sessions','POST',{whiteboardId:board.id,title:'Algebra',scheduledAt:'2027-03-02T10:00:00.000Z'},token)).data;
 assert.equal((await req('/api/sessions','GET',null,token)).data[0].id,scheduled.id);
 const stranger=(await req('/api/identity','POST')).data.token;
 assert.equal((await req('/api/sessions/'+scheduled.id,'DELETE',null,stranger)).status,404);
 const student=connect(scheduled.id);await student.next('waiting');student.ws.send(JSON.stringify({type:'stroke',pageId:board.pages[0].id,stroke:{id:'bad',points:[]}}));
 await new Promise(resolve=>setTimeout(resolve,100));assert.equal(student.queue.some(m=>m.type==='snapshot'),false);
 assert.equal((await req('/api/boards/'+board.id,'GET',null,token)).data.pages[0].strokes.length,0);
 const teacher=connect(scheduled.id,token);await teacher.next('snapshot');const snapshot=await student.next('snapshot');assert.equal(snapshot.board.id,board.id);
 const newPage={id:'second-page',title:'Second',images:[],strokes:[]};
 teacher.ws.send(JSON.stringify({type:'board',board:{...board,pages:[...board.pages,newPage]},activePageId:newPage.id}));
 assert.equal((await student.next('snapshot')).session.activePageId,newPage.id);
 student.ws.send(JSON.stringify({type:'stroke',pageId:newPage.id,stroke:{id:'allowed',authorId:'fake',color:'#000',width:3,points:[]}}));
 assert.equal((await teacher.next('stroke')).stroke.authorId,'student');
 teacher.ws.close();await student.next('waiting');student.ws.send(JSON.stringify({type:'undo',pageId:board.pages[0].id}));
 await req('/api/sessions/'+scheduled.id,'DELETE',null,token);assert.equal((await req('/api/sessions','GET',null,token)).data.length,0);student.ws.close();console.log('Teacher identity, scheduling and server-enforced waiting room passed');
}finally{server.kill();await once(server,'exit').catch(()=>{});await rm(data,{recursive:true,force:true});}

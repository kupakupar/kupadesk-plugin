import fs from 'node:fs/promises';
import fsEvents from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {startBootstrap} from './bootstrap.mjs';
import {ensureEntry,publishEntry} from './page-entry.mjs';
import {onRequest as pendingRequest} from './guard.js';

const shellDir=fileURLToPath(new URL('.',import.meta.url));
const json=async file=>JSON.parse(await fs.readFile(file,'utf8'));
let context,required,initializing,activation,startingHelper,retryTimer;
function warn(code){try{void context?.input?.client?.app?.log?.({body:{service:'kupadesk-loader',level:'warn',message:code}})?.catch?.(()=>{});}catch{}}
function observeMiddleware(core){
  let watcher,retry,notificationRetry,closed=false,updating=false,again=false;
  async function refresh(){
    if(closed)return;if(updating){again=true;return;}updating=true;
    try{
      const file=await localFile(shellDir,'kupadesk.middleware.js');
      if(await fs.readFile(file,'utf8')!=="export {onRequest} from './.runtime/kupadesk.middleware.js';\n")return;
      const stat=await fs.stat(file),date=new Date(Math.max(Date.now(),stat.mtimeMs+2));if(!closed)await fs.utimes(file,date,date);
    }catch{warn('middleware_notification_failed');if(!closed&&!notificationRetry){notificationRetry=setTimeout(()=>{notificationRetry=null;void refresh();},1000);notificationRetry.unref?.();}}
    finally{updating=false;if(again){again=false;void refresh();}}
  }
  function watch(){
    if(closed)return;
    try{
      const handle=fsEvents.watch(path.join(shellDir,'.runtime'),{persistent:false},(_event,name)=>{if(name==null||String(name)==='kupadesk.middleware.js')void refresh();});watcher=handle;
      handle.on('error',()=>{if(watcher!==handle)return;handle.close();watcher=null;warn('middleware_notification_failed');retry=setTimeout(watch,1000);retry.unref?.();});
      void refresh();
    }catch{warn('middleware_notification_failed');retry=setTimeout(watch,1000);retry.unref?.();}
  }
  watch();
  return {...core,stop(){
    closed=true;clearTimeout(retry);clearTimeout(notificationRetry);
    try{watcher?.close();}catch{warn('middleware_notification_failed');}
    return core.stop?.();
  }};
}
async function localFile(root,...parts){
  let file=root;
  for(const part of parts){file=path.join(file,part);if((await fs.lstat(file)).isSymbolicLink())throw Error('private_core_invalid');}
  return file;
}
function validatePointer(p){
  if(p?.format!==1||!Number.isSafeInteger(p.sequence)||p.sequence<1||
    !/^0\.\d+\.\d+$/.test(p.version)||!/^[a-f0-9]{64}$/.test(p.sha256)||
    !/^[a-f0-9]{64}$/.test(p.entrySha256))throw Error('private_core_invalid');
}
function identical(a,b){
  if(a.sequence!==b.sequence&&a.sha256!==b.sha256)return false;
  if(a.sequence!==b.sequence||a.sha256!==b.sha256||a.version!==b.version||a.entrySha256!==b.entrySha256)
    throw Error('private_core_conflict');
  return true;
}

// A queue serializes *preparation*. Only the serving slot accepts requests.
// Disk installation calls beforeCommit after verifying its immutable inputs.
const pending=new Map(), completions=new Map();
let serving, queue=Promise.resolve(), barrier, endpoint;
async function openRuntime(pointer,url,previousSequence,beforeCommit,retirePrevious){
  const home=await localFile(path.resolve(context.input.directory),'kupadesk-runtime');
  const file=await localFile(home,'releases',pointer.sha256,'loader-runtime.mjs');
  const data=await fs.readFile(file);
  if(data.length>128*1024||createHash('sha256').update(data).digest('hex')!==pointer.entrySha256)throw Error('private_core_invalid');
  const module=await import(pathToFileURL(file).href);
  return module.start({input:{...context.input,kupadeskActivationUrl:url},options:context.options,
    shellDir,required,pointer,previousSequence,beforeCommit,retirePrevious});
}
async function attach(slot,url){
  if(!slot||!url||url===slot.url)return;
  await slot.core.setActivationUrl?.(url);
  slot.url=url;
}
async function switchTo(job){
  const {pointer}=job, prior=serving;
  if(prior){
    if(identical(prior.pointer,pointer)){await attach(prior,job.url);return prior.core;}
    if(prior.pointer.sequence>pointer.sequence)return prior.core;
  }
  let resume,ready,retiring;
  // A slow socket drain must not hold the new generation or the upgrade queue.
  function retirePrevious(){
    if(!prior||retiring)return;
    try{retiring=Promise.resolve(prior.core.stop?.()).catch(()=>warn('runtime_retire_failed'));}
    catch{warn('runtime_retire_failed');retiring=Promise.resolve();}
  }
  async function beforeCommit(){
    if(!prior||resume)return;
    barrier=new Promise(resolve=>{resume=resolve;});
    if(prior.users){
      let timer;
      try{
        await new Promise((done,fail)=>{
          prior.idle=done;
          timer=setTimeout(()=>fail(Error('runtime_busy')),2500);
        });
      }finally{clearTimeout(timer);prior.idle=null;}
    }
  }
  try{
    const url=endpoint||job.url;
    ready=await openRuntime(pointer,url,prior?.pointer.sequence,beforeCommit,retirePrevious);
    if(typeof ready?.onRequest!=='function')throw Error('private_core_invalid');
    // Pre-051 loaders do not call the barrier themselves.
    await beforeCommit();
    const next={core:observeMiddleware(ready),pointer,url,users:0,id:randomUUID()};
    serving=next;
    // Magpie can serialize state before onResponse. A recycled numeric
    // diagnostic id must never complete a request from another generation.
    if(prior){
      completions.set(prior.id,prior.core.onResponse);
      if(completions.size>3)completions.delete(completions.keys().next().value);
    }
  }catch(error){
    try{await ready?.stop?.();}catch{warn('runtime_retire_failed');}
    throw error;
  }finally{barrier=null;resume?.();}
  retirePrevious();
  await attach(serving,endpoint||job.url).catch(()=>warn('activation_endpoint_unavailable'));
  return serving.core;
}
async function loadRuntime(value,url){
  validatePointer(value);
  const pointer={...value};
  if(serving){
    if(identical(serving.pointer,pointer)){
      await attach(serving,endpoint||url);
      return serving.core;
    }
    if(serving.pointer.sequence>pointer.sequence)return serving.core;
  }
  for(const job of pending.values()){
    if(identical(job.pointer,pointer)){
      if(url)job.url=url;
      return job.promise;
    }
  }
  const job={pointer,url};
  pending.set(pointer.sequence,job);
  job.promise=queue.then(()=>switchTo(job)).finally(()=>pending.delete(pointer.sequence));
  queue=job.promise.catch(()=>{});
  return job.promise;
}
async function useServing(call,missing){
  if(!serving&&context){
    try{
      const first=pending.values().next().value;
      await (first?first.promise:initialize(context.input,context.options));
    }catch{warn('private_core_unavailable');}
  }
  while(barrier)await barrier;
  const slot=serving;
  if(!slot)return missing();
  slot.users++;
  try{return await call(slot);}
  finally{if(--slot.users===0)slot.idle?.();}
}
async function publishEndpoint(url){
  await publishEntry(shellDir,url);
  endpoint=url;
  await attach(serving,url).catch(()=>warn('activation_endpoint_unavailable'));
}
function startHelper(){
  if(activation||startingHelper)return startingHelper;
  clearTimeout(retryTimer);
  startingHelper=startBootstrap(context.input,shellDir,{onEndpoint:publishEndpoint,onPrepared:loadRuntime,onRestore:async(pointer,url)=>{
    await loadRuntime(pointer,url);
    const unavailable=()=>{throw Object.assign(Error('runtime_unavailable'),{code:'runtime_unavailable'});};
    return useServing(({core})=>typeof core.restoreAuthorization==='function'?core.restoreAuthorization():unavailable(),unavailable);
  }})
    .then(async helper=>{
      try{await publishEndpoint(helper.url);activation=helper;}
      catch(error){await helper.stop?.();throw error;}
    })
    .catch(()=>{warn('activation_helper_unavailable');retryTimer=setTimeout(()=>void startHelper(),3000);retryTimer.unref?.();})
    .finally(()=>{startingHelper=null;});
  return startingHelper;
}
export function initialize(input,options={}){
  if(!input?.directory||typeof input.directory!=='string')return Promise.reject(Error('private_core_missing'));
  if(context&&path.resolve(context.input.directory)!==path.resolve(input.directory))return Promise.reject(Error('runtime_directory_mismatch'));
  if(serving)return barrier?barrier.then(()=>serving.core):Promise.resolve(serving.core);
  if(!initializing)context={input,options};
  initializing??=(async()=>{
    await ensureEntry(shellDir);
    required=await json(path.join(shellDir,'target.json'));
    if(required.format!==1||!/^0\.\d+\.\d+$/.test(required.version)||!Number.isSafeInteger(required.sequence)||required.sequence<1)throw Error('loader_target_invalid');
    // A verified local runtime must not depend on an optional UI service.
    void startHelper();
    let pointer;
    try{const home=await localFile(path.resolve(input.directory),'kupadesk-runtime');pointer=await json(await localFile(home,'current.json'));}
    catch(error){if(error.code!=='ENOENT')throw error;}
    if(pointer)return loadRuntime(pointer,activation?.url);
    return null;
  })();
  const current=initializing;
  const forget=()=>{if(initializing===current)initializing=null;};
  void current.then(core=>{if(core)forget();},forget);
  return current;
}
export async function request(body,ctx){
  return useServing(slot=>{
    try{if(ctx?.state&&typeof ctx.state==='object')ctx.state.kupadeskRuntime=slot.id;}catch{}
    return slot.core.onRequest(body,ctx);
  },()=>pendingRequest(body,{...ctx,options:ctx?.options??context?.options}));
}
export async function response(body,ctx){
  const id=ctx?.state?.kupadeskRuntime;
  if(id&&id!==serving?.id)return completions.get(id)?.(body,ctx);
  return serving?.core.onResponse?.(body,ctx);
}

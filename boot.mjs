import fs from 'node:fs/promises';
import fsEvents from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {startBootstrap} from './bootstrap.mjs';
import {ensureEntry,publishEntry} from './page-entry.mjs';
import {onRequest as pendingRequest} from './guard.js';

const shellDir=fileURLToPath(new URL('.',import.meta.url));
const json=async file=>JSON.parse(await fs.readFile(file,'utf8'));
let context,required,initializing,loaded,activation,startingHelper,retryTimer;
function warn(code){try{void context?.input?.client?.app?.log?.({body:{service:'kupadesk-loader',level:'warn',message:code}})?.catch?.(()=>{});}catch{}}
function observeMiddleware(core){
  let watcher,retry,notificationRetry,closed=false,updating=false,again=false;
  async function refresh(){
    if(closed)return;if(updating){again=true;return;}updating=true;
    try{
      const file=await localFile(shellDir,'kupadesk.middleware.js');
      if(await fs.readFile(file,'utf8')!=="export {onRequest} from './.runtime/kupadesk.middleware.js';\n")return;
      const stat=await fs.stat(file),date=new Date(Math.max(Date.now(),stat.mtimeMs+2));await fs.utimes(file,date,date);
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
  return {...core,stop(){closed=true;clearTimeout(retry);clearTimeout(notificationRetry);watcher?.close();return core.stop?.();}};
}
async function localFile(root,...parts){
  let file=root;
  for(const part of parts){file=path.join(file,part);if((await fs.lstat(file)).isSymbolicLink())throw Error('private_core_invalid');}
  return file;
}
function loadRuntime(pointer,url){
  if(loaded && (loaded.sha===pointer.sha256 || loaded.sequence>pointer.sequence)){
    if(url)void loaded.promise.then(core=>core.setActivationUrl?.(url)).catch(()=>{});
    return loaded.promise;
  }
  // The helper can announce an upgrade while the previous signed loader
  // is still starting. Only one loader may publish into .runtime at a time.
  const previous=loaded;
  const promise=(async()=>{
    const retiring=await previous?.promise.catch(()=>null);
    const home=await localFile(path.resolve(context.input.directory),'kupadesk-runtime');
    if(pointer.format!==1||!Number.isSafeInteger(pointer.sequence)||pointer.sequence<1||
      !/^[a-f0-9]{64}$/.test(pointer.sha256)||!/^[a-f0-9]{64}$/.test(pointer.entrySha256))throw Error('private_core_invalid');
    const file=await localFile(home,'releases',pointer.sha256,'loader-runtime.mjs'),data=await fs.readFile(file,'utf8');
    if(Buffer.byteLength(data)>128*1024||createHash('sha256').update(data).digest('hex')!==pointer.entrySha256)throw Error('private_core_invalid');
    const module=await import(pathToFileURL(file).href);
    const core=await module.start({input:{...context.input,kupadeskActivationUrl:url},options:context.options,shellDir,required,pointer,previousSequence:retiring?previous.sequence:undefined});
    const ready=observeMiddleware(core);
    try{await retiring?.stop?.();}catch{warn('runtime_retire_failed');}
    return ready;
  })();
  const next={sha:pointer.sha256,sequence:pointer.sequence,promise};
  loaded=next;
  void promise.catch(()=>{next.failed=true;if(loaded===next)loaded=previous?.failed?null:previous;});
  return promise;
}
function startHelper(){
  if(activation||startingHelper)return startingHelper;
  clearTimeout(retryTimer);
  startingHelper=startBootstrap(context.input,shellDir,{onEndpoint:url=>publishEntry(shellDir,url),onPrepared:(pointer,url)=>loadRuntime(pointer,url),onRestore:async(pointer,url)=>{
    const core=await loadRuntime(pointer,url);if(typeof core.restoreAuthorization!=='function')throw Object.assign(Error('runtime_unavailable'),{code:'runtime_unavailable'});
    await core.restoreAuthorization();
  }})
    .then(async helper=>{activation=helper;await publishEntry(shellDir,helper.url);const core=loaded?await loaded.promise:null;await core?.setActivationUrl?.(helper.url);})
    .catch(()=>{warn('activation_helper_unavailable');retryTimer=setTimeout(()=>void startHelper(),3000);retryTimer.unref?.();})
    .finally(()=>{startingHelper=null;});
  return startingHelper;
}
export function initialize(input,options={}){
  context={input,options};
  initializing??=(async()=>{
    if(typeof input?.directory!=='string')throw Error('private_core_missing');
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
  void current.catch(()=>{if(initializing===current)initializing=null;});
  return current;
}
async function runtime(){
  if(loaded)return loaded.promise;
  if(!context)return null;
  // Absence is cached. Preparation callbacks or a host reload supply the core.
  return initialize(context.input,context.options);
}
export async function request(body,ctx){
  let core;
  try{core=await runtime();}catch{warn('private_core_unavailable');}
  return core?core.onRequest(body,ctx):pendingRequest(body,{...ctx,options:ctx?.options??context?.options});
}
export async function response(body,ctx){const core=await runtime();return core?.onResponse?.(body,ctx);}

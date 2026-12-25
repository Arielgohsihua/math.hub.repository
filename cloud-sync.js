/* Math Hub: opt-in private GitHub backup. Existing local storage stays authoritative offline. */
(() => {
  'use strict';
  const API = 'https://api.github.com';
  const FILE = 'math-hub-attempts.json.gz';
  const SETTINGS = 'ink-cloud-v1-repo';
  const SESSION = 'ink-cloud-v1-token';
  const SEEN = 'ink-cloud-v1-baseline:';
  const VAULT = 'INK-cloud-connection-v1';
  const MAX_BYTES = 15 * 1024 * 1024;
  const MAX_JSON = 80 * 1024 * 1024;
  const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', {fatal: true});
  const digestCache = new Map();
  const empty = () => ({version: 1, records: [], sheets: [], assets: {}});
  const safeRead = (storage,key) => { try { return storage.getItem(key) || ''; } catch { return ''; } };
  const safeWrite = (storage,key,value) => { try { value ? storage.setItem(key,value) : storage.removeItem(key); } catch {} };
  // A dedicated, browser-local credential vault; no access token in the public repo,
  // localStorage, exported workbooks, or the remote attempts payload.
  function vault(action,value){return new Promise((resolve,reject)=>{
    const req=indexedDB.open(VAULT,1);req.onupgradeneeded=()=>req.result.createObjectStore('connection');
    req.onerror=()=>reject(Error('Remembered connection storage unavailable.'));
    req.onsuccess=()=>{const d=req.result;let result;try{const tx=d.transaction('connection',action==='get'?'readonly':'readwrite'),s=tx.objectStore('connection');
      const r=action==='get'?s.get('device'):action==='put'?s.put(value,'device'):s.delete('device');
      r.onsuccess=()=>{result=r.result;};tx.oncomplete=()=>{d.close();resolve(result);};tx.onabort=()=>{d.close();reject(Error('Remembered connection could not be saved.'));};
    }catch(e){d.close();reject(e);}};
  });}
  async function rememberConnection(repo,token){const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']),iv=crypto.getRandomValues(new Uint8Array(12));const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode(repo)},key,encoder.encode(token));await vault('put',{repo,key,iv,ciphertext});}
  async function rememberedConnection(){const v=await vault('get');if(!v)return null;const clear=await crypto.subtle.decrypt({name:'AES-GCM',iv:v.iv,additionalData:encoder.encode(v.repo)},v.key,v.ciphertext);const token=decoder.decode(clear);if(!token.startsWith('github_pat_'))return null;return {repo:v.repo,token};}
  function canonical(x) {
    if (x === null || typeof x !== 'object') return JSON.stringify(x);
    if (Array.isArray(x)) return '['+x.map(v=>canonical(v) ?? 'null').join(',')+']';
    return '{'+Object.keys(x).filter(k=>x[k]!==undefined).sort().map(k=>JSON.stringify(k)+':'+canonical(x[k])).join(',')+'}';
  }
  async function hash(text) {
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(text))),b=>b.toString(16).padStart(2,'0')).join('');
  }
  async function imageKey(value) {
    if (typeof value !== 'string' || !/^data:image\/(?:png|jpeg|webp);base64,/.test(value)) throw Error('Unsupported worksheet image. Use the local backup instead.');
    if (!digestCache.has(value)) {
      if (digestCache.size >= 250) digestCache.clear();
      digestCache.set(value, hash(value));
    }
    return digestCache.get(value);
  }
  function cleanAttempt(a) {
    const next = {...a};
    if (a.review) {
      next.review = Object.fromEntries(Object.entries(a.review).filter(([,r])=>r && (r.flag || r.note || (r.result && r.result !== 'Unrated'))));
      if (!Object.keys(next.review).length) delete next.review;
    }
    return next;
  }
  async function packImages(obj, assets) {
    if (!Array.isArray(obj.images)) throw Error('Invalid worksheet layout.');
    const refs = [];
    for (const value of obj.images) {
      if (!value) { refs.push(null); continue; }
      const key = await imageKey(value); assets[key] = value; refs.push(key);
    }
    return {...obj,images:refs};
  }
  async function pack(state) {
    const payload = empty(), needed = new Set((state.archive || []).map(a=>a.chapter));
    for (const a of state.archive || []) {
      const attempt = await packImages(cleanAttempt(a),payload.assets);
      payload.records.push({hash:await hash(canonical(attempt)),attempt});
    }
    for (const s of state.custom || []) if (needed.has(s.id)) payload.sheets.push(await packImages(s,payload.assets));
    return payload;
  }
  function unpackImages(obj,assets) {
    if (!Array.isArray(obj.images)) throw Error('Invalid cloud worksheet.');
    return {...obj,images:obj.images.map(key=>{
      if (key === null) return '';
      const img=assets[key];
      if (!/^[0-9a-f]{64}$/.test(key) || typeof img !== 'string' || !/^data:image\/(?:png|jpeg|webp);base64,/.test(img)) throw Error('Cloud backup is missing a worksheet image.');
      return img;
    })};
  }
  async function validate(payload) {
    if (!payload || payload.version !== 1 || !Array.isArray(payload.records) || !Array.isArray(payload.sheets) || !payload.assets || typeof payload.assets !== 'object') throw Error('This is not a Math Hub cloud backup.');
    const ids=new Set();
    for (const rec of payload.records) {
      if (typeof rec?.attempt?.id!=='string' || !rec.attempt.id || ids.has(rec.attempt.id) || rec.hash !== await hash(canonical(rec.attempt))) throw Error('Cloud backup integrity check failed. Your local attempts have not been changed.');
      ids.add(rec.attempt.id); unpackImages(rec.attempt,payload.assets);
    }
    for (const s of payload.sheets) unpackImages(s,payload.assets);
    for (const [key,img] of Object.entries(payload.assets)) if (key !== await imageKey(img)) throw Error('Cloud worksheet image integrity check failed.');
    return payload;
  }
  async function merge(local,remote,baseline) {
    const records=new Map(remote.records.map(r=>[r.attempt.id,r]));
    for (const r of local.records) {
      const id=r.attempt.id, other=records.get(id), old=baseline[id];
      if (!other || other.hash===r.hash || old===other.hash) { records.set(id,r); continue; }
      if (old===r.hash) continue; // no local edits since the last sync
      // If both devices edited the same attempt, preserve both versions rather than lose feedback.
      const copyId=id+'-conflict-'+r.hash.slice(0,16);
      if (!records.has(copyId)) {
        const attempt={...r.attempt,id:copyId,title:r.attempt.title+' (conflict copy)'};
        records.set(copyId,{attempt,hash:await hash(canonical(attempt))});
      }
    }
    const sheets=new Map(remote.sheets.map(s=>[s.id,s]));
    for (const s of local.sheets) if (!sheets.has(s.id) || s.images.length>sheets.get(s.id).images.length) sheets.set(s.id,s);
    const allAssets={...remote.assets,...local.assets}, assets=Object.create(null);
    for (const obj of [...Array.from(records.values(),r=>r.attempt),...sheets.values()]) for (const key of obj.images) if (key!==null) assets[key]=allAssets[key];
    return {version:1,records:Array.from(records.values()),sheets:Array.from(sheets.values()),assets};
  }
  async function gzip(payload) {
    const json=JSON.stringify(payload), bytes=encoder.encode(json);
    if (bytes.byteLength>MAX_JSON) throw Error('Cloud backup is too large. Local work is intact; export a workbook backup.');
    const compressed=await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
    if (compressed.byteLength>MAX_BYTES) throw Error('Cloud backup reached its 15 MB limit. Your local attempts remain saved.');
    return new Uint8Array(compressed);
  }
  async function gunzip(bytes) {
    if (bytes.byteLength>MAX_BYTES) throw Error('Cloud backup exceeds the supported size.');
    const reader=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    const chunks=[]; let total=0;
    try {
      while (true) {const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>MAX_JSON)throw Error('Cloud backup exceeds the decompressed size limit.');chunks.push(value);}
    } finally {await reader.cancel().catch(()=>{});reader.releaseLock();}
    const whole=new Uint8Array(total);let offset=0;for(const c of chunks){whole.set(c,offset);offset+=c.byteLength;}
    return validate(JSON.parse(decoder.decode(whole)));
  }
  const toBase64=bytes=>{let text='';for(let i=0;i<bytes.length;i+=32768)text+=String.fromCharCode(...bytes.subarray(i,i+32768));return btoa(text);};
  const fromBase64=text=>Uint8Array.from(atob(text.replace(/\s/g,'')),c=>c.charCodeAt(0));
  const sizeText=bytes=>bytes<1024?bytes+' B':bytes<1024*1024?(bytes/1024).toFixed(1)+' KB':(bytes/1024/1024).toFixed(1)+' MB';
  function signature(p) {return canonical({records:p.records.map(r=>[r.attempt.id,r.hash]).sort((a,b)=>a[0].localeCompare(b[0])),sheets:p.sheets.slice().sort((a,b)=>a.id.localeCompare(b.id)),assets:Object.keys(p.assets).sort()});}
  function baselineMap(payload) {return Object.fromEntries(payload.records.map(r=>[r.attempt.id,r.hash]));}
  function questionCount(payload){const questions=new Set();for(const r of payload.records||[]){const a=r.attempt;for(let i=0;i<(a.data||[]).length;i++)if(a.data[i]?.strokes?.length)questions.add(JSON.stringify([a.chapter,i]));}return questions.size;}

  // Export pure helpers only to a test environment; the live workbook is never stored in global settings.
  if (typeof document==='undefined') {
    if (typeof module!=='undefined') module.exports={pack,merge,gzip,gunzip,unpackImages,signature,baselineMap,questionCount,empty};
    return;
  }
  if (typeof $!=='function'||typeof indexedDB==='undefined'||!window.crypto?.subtle||typeof CompressionStream!=='function') return;
  const style=document.createElement('style');style.textContent=`#cloudOpen{white-space:nowrap}#cloudDialog{width:min(535px,94vw);border:1px solid #cbd0c4;border-radius:14px;padding:20px;color:#20231f;background:#f7f8f4}#cloudDialog::backdrop{background:#18231d99}#cloudDialog h2{margin:0;font-size:22px}#cloudDialog p{line-height:1.5;margin:10px 0}#cloudDialog label{display:block;margin:12px 0;font-weight:600}#cloudDialog input{width:100%;padding:10px;border:1px solid #cbd0c4;border-radius:8px;background:white;color:#20231f;margin-top:5px}#cloudDialog .cloudHeading,#cloudDialog .cloudActions{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}#cloudDialog .cloudActions{justify-content:flex-start;margin-top:14px}#cloudDialog .cloudStatus{border:1px solid #ccd7c3;border-radius:9px;padding:12px;background:white;overflow-wrap:anywhere}#cloudDialog a{color:#355916}#cloudDialog ol{padding-left:24px;line-height:1.5}#cloudDialog details{margin:14px 0}`;document.head.append(style);
  const openBtn=document.createElement('button');openBtn.id='cloudOpen';openBtn.textContent='Cloud sync';openBtn.title='Sync saved attempts with your other devices';document.querySelector('header').append(openBtn);
  const dialog=document.createElement('dialog');dialog.id='cloudDialog';
  dialog.innerHTML=`<div class="cloudHeading"><h2>Cloud sync</h2><button id="cloudClose" aria-label="Close cloud sync">Close</button></div><p>Keep one complete bank of your worked questions across laptops. Saved questions from both devices are combined, so the more complete copy is never replaced by an empty one. Drafts stay local.</p><p class="cloudStatus" id="cloudState" role="status" aria-live="polite">Not connected. Your attempts are still saved on this device.</p><div id="cloudSetup"><label>Private storage repository <input id="cloudRepo" type="text" autocomplete="off" placeholder="your-name/math-hub-private-sync" spellcheck="false"></label><label>Connection key <input id="cloudToken" type="password" autocomplete="off" placeholder="Paste your Math Hub connection key"></label><label style="display:flex;gap:8px;align-items:center;font-weight:400"><input id="cloudRemember" type="checkbox" checked style="width:18px;margin:0"> Remember this laptop for automatic sync</label></div><div class="cloudActions"><button id="cloudConnect" class="active">Connect &amp; sync</button><button id="cloudNow" disabled>Sync now</button><button id="cloudCopy" hidden>Copy connection key</button><button id="cloudDisconnect" disabled>Disconnect</button></div><details id="cloudHelp"><summary>Connect another laptop</summary><ol><li>On a connected laptop, select <b>Copy connection key</b>.</li><li>Transfer the key privately to your other laptop. Treat it like a password; don't post it online or send it in chat.</li><li>Open Math Hub on that laptop, select Cloud sync, paste the key, and select Connect &amp; sync.</li></ol><p>Need a new key? <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">Create a fine-grained token</a> scoped only to the private storage repository with Contents: Read and write.</p></details><p style="font-size:13px;color:#566052">Automatic sync runs while this tab is open. Remembered connections are stored on this browser, not in the repository or your backup. A cloud backup stores one copy of each worksheet image and is compressed.</p>`;
  document.body.append(dialog);
  const el=id=>document.getElementById(id), repoInput=el('cloudRepo'), tokenInput=el('cloudToken');
  let repo=safeRead(localStorage,SETTINGS), token=safeRead(sessionStorage,SESSION), branch='', busy=false, timer, generation=0, cache=null, syncAgain=false, remembered=false;
  repoInput.value=repo||'Arielgohsihua/math-hub-private-sync';
  function status(message,connected=!!token) {el('cloudState').textContent=message;openBtn.textContent=connected?'Cloud sync · on':'Cloud sync';el('cloudNow').disabled=!connected||busy;el('cloudDisconnect').disabled=!connected||busy;el('cloudConnect').disabled=busy;el('cloudSetup').hidden=connected&&!busy;el('cloudConnect').hidden=connected&&!busy;el('cloudCopy').hidden=!connected;el('cloudCopy').disabled=busy;}
  function authHeaders(accept='application/vnd.github+json') {return {'Authorization':'Bearer '+token,'Accept':accept,'X-GitHub-Api-Version':'2022-11-28'};}
  async function request(path,{method='GET',body,accept,etag}={}) {
    const headers=authHeaders(accept);if(body!==undefined)headers['Content-Type']='application/json';if(etag)headers['If-None-Match']=etag;
    const response=await fetch(API+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body),cache:'no-store',redirect:'error',signal:AbortSignal.timeout(30000)});
    if(response.status===401)throw Error('GitHub token expired or is invalid. Reconnect with a new token.');
    if(response.status===403||response.status===429)throw Error('GitHub rejected the request or rate-limited it. Check token permissions and try later.');
    if(response.status!==304 && response.status!==404 && !response.ok && response.status!==409 && response.status!==422)throw Error('GitHub Sync error ('+response.status+'). Your attempts are safe locally.');
    return response;
  }
  const path=()=>'/repos/'+repo.split('/').map(encodeURIComponent).join('/');
  async function verifyRepo(){
    const res=await request(path());if(!res.ok)throw Error('Private storage repository not found. Check its name and token access.');const info=await res.json();
    if(info.private!==true)throw Error('Choose a private repository; practice attempts must not be published with the website.');
    if(info.archived||info.disabled||!info.default_branch)throw Error('Choose an active repository initialized with a README.');
    branch=info.default_branch;
  }
  // Read one original worked-solution crop on demand, using the existing private connection.
  window.mathHubGetWorkedSolution=async(chapter,question)=>{
    const counts={'11':14,'12':27,'21':32};
    if(!Object.hasOwn(counts,chapter)||!Number.isInteger(question)||question<1||question>counts[chapter])throw Error('No worked solution is available for this question.');
    if(!token||repo.toLowerCase()!=='arielgohsihua/math-hub-private-sync')throw Error('Connect Math Hub to your private cloud storage to view Ric’s solutions.');
    const ticket=generation;
    const response=await request(path()+'/contents/solutions/'+chapter+'-'+question+'.jpg?ref=main');
    if(ticket!==generation||!token)throw Error('Cloud sync connection changed.');
    if(!response.ok)throw Error('The private worked solution could not be retrieved.');
    const meta=await response.json();
    if(meta.type!=='file'||meta.encoding!=='base64'||!meta.content||meta.size>1000000)throw Error('Unexpected worked solution file.');
    return new Blob([fromBase64(meta.content)],{type:'image/jpeg'});
  };
  async function fetchCloud(){
    const url=path()+'/contents/'+FILE+'?ref='+encodeURIComponent(branch);
    const response=await request(url,{etag:cache?.etag});
    if(response.status===304&&cache)return cache;
    if(response.status===404){cache={payload:empty(),sha:null,etag:null,bytes:0};return cache;}
    if(!response.ok)throw Error('Could not read cloud backup.');
    const meta=await response.json();if(meta.type!=='file'||!meta.sha||meta.size>MAX_BYTES)throw Error('Unexpected or oversized cloud backup file.');
    if(cache?.sha===meta.sha){cache.etag=response.headers.get('etag');return cache;}
    let bytes;
    if(meta.encoding==='base64'&&meta.content)bytes=fromBase64(meta.content);
    else {const raw=await request(url,{accept:'application/vnd.github.raw+json'});if(!raw.ok)throw Error('Cloud backup could not be downloaded.');bytes=new Uint8Array(await raw.arrayBuffer());}
    cache={payload:await gunzip(bytes),sha:meta.sha,etag:response.headers.get('etag'),bytes:bytes.byteLength};return cache;
  }
  async function upload(payload,previous){
    const bytes=await gzip(payload),body={message:'Sync Math Hub saved attempts',content:toBase64(bytes),branch};if(previous.sha)body.sha=previous.sha;
    const response=await request(path()+'/contents/'+FILE,{method:'PUT',body});
    if(response.status===409||response.status===422){cache=null;return null;}
    if(!response.ok)throw Error('Could not write the cloud backup. Check Contents write permission.');
    const result=await response.json();cache={payload,sha:result.content?.sha,etag:null,bytes:bytes.byteLength};return cache;
  }
  const loadBaseline=()=>{try{return JSON.parse(safeRead(localStorage,SEEN+repo))||{};}catch{return {};}};
  const saveBaseline=b=>safeWrite(localStorage,SEEN+repo,JSON.stringify(b));
  let localPackedCache=null;
  const localSignature=state=>JSON.stringify({archive:state.archive||[],custom:state.custom||[]});
  function readRevision(){return new Promise((resolve,reject)=>{try{const tx=db.transaction('state'),r=tx.objectStore('state').get(WORKBOOK_REV);r.onsuccess=()=>resolve(r.result||null);r.onerror=()=>reject(Error('Device storage could not be read.'));}catch{reject(Error('Device storage is not ready. Reload and try again.'));}});}
  async function readLocal(){
    const rev=await readRevision();
    if(rev&&localPackedCache?.revision===rev)return localPackedCache;
    const {state,revision}=await new Promise((resolve,reject)=>{const tx=db.transaction('state'),os=tx.objectStore('state'),w=os.get('workbook'),v=os.get(WORKBOOK_REV);tx.oncomplete=()=>resolve({state:w.result||{archive:[],custom:[],drafts:{}},revision:v.result||null});tx.onabort=()=>reject(Error('Device storage could not be read.'));});
    const out={revision,payload:await pack(state),before:localSignature(state)};
    if(revision)localPackedCache=out;
    return out;
  }
  function canApply(){return document.body.classList.contains('library')&&!document.body.classList.contains('bankView');}
  async function applyCloud(initial,payload){
    if(!canApply())return false;
    const decoded=payload.records.map(r=>unpackImages(r.attempt,payload.assets)),sheets=payload.sheets.map(s=>unpackImages(s,payload.assets));
    const planned=planTransfer({version:2,archive:decoded,custom:sheets},[],chapters);
    const nextArchive=planned.added.sort((a,b)=>Date.parse(a.date)-Date.parse(b.date)),extras=planned.extras;
    return new Promise((resolve,reject)=>{
      let skipped=false,nextCustom;const tx=db.transaction('state','readwrite'),os=tx.objectStore('state'),r=os.get('workbook'),v=os.get(WORKBOOK_REV);
      v.onsuccess=()=>{
        const stored=r.result||{archive:[],custom:[],drafts:{}};
        if(!canApply()||initial.revision!==(v.result||null)||initial.before!==localSignature(stored)){skipped=true;localPackedCache=null;return;}
        nextCustom=[...(stored.custom||[]),...extras];
        // Cloud only updates saved attempts; the live working drafts are separate and untouched.
        putWorkbook(os,{archive:nextArchive,custom:nextCustom,drafts:stored.drafts||{}},false);
      };
      tx.onabort=()=>reject(Error('Unable to save imported attempts on this device. The cloud copy is intact.'));
      tx.oncomplete=()=>{if(skipped){resolve(false);return;}archive=nextArchive;custom=nextCustom;chapters.push(...extras);if(canApply())menu();resolve(true);};
    });
  }
  function schedule(delay=10000){clearTimeout(timer);if(token)timer=setTimeout(()=>{if(document.visibilityState==='visible')sync();},delay);}
  async function sync(){
    if(!token||!repo)return;
    if(busy){syncAgain=true;return;}
    if(!db){schedule(2000);return;}
    if(current||Date.now()-lastInkAt<2500){schedule(5000);return;}
    busy=true;const ticket=generation;status('Syncing saved attempts…');
    try{
      await verifyRepo();
      for(let attempt=0;attempt<3;attempt++){
        if(ticket!==generation)return;
        const initial=await readLocal(),local=initial.payload,remote=await fetchCloud(),base=loadBaseline();
        if(current||Date.now()-lastInkAt<2500){schedule(5000);return;}
        const localSig=signature(local),remoteSig=signature(remote.payload);
        const merged=localSig===remoteSig?local:await merge(local,remote.payload,base),mergedSig=merged===local?localSig:signature(merged);
        if(ticket!==generation)return;
        let final=remote;
        if(!remote.sha||mergedSig!==remoteSig) {final=await upload(merged,remote);if(!final)continue;}
        if(ticket!==generation)return;
        let applied=true;
        if(mergedSig!==localSig)applied=await applyCloud(initial,merged);
        if(ticket!==generation)return;
        if(applied){saveBaseline(baselineMap(merged));status('Synced '+questionCount(merged)+' distinct worked question(s) · '+merged.records.length+' saved attempt(s) · '+sizeText(final.bytes)+' · '+new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})+(remembered?' · This laptop remembered.':''));}
        else {const common={...base},cloud=baselineMap(merged);for(const r of local.records)if(cloud[r.attempt.id]===r.hash)common[r.attempt.id]=r.hash;saveBaseline(common);status('Cloud backup saved. Return to the menu to receive attempts from your other device.');schedule(15000);}
        return;
      }
      throw Error('Another device is syncing. Try again in a moment.');
    }catch(err){if(ticket===generation)status((err?.message||'Sync failed.')+' Local work is safe.');}
    finally{busy=false;status(el('cloudState').textContent);if(syncAgain){syncAgain=false;schedule(2000);}}
  }
  openBtn.onclick=()=>{if(!dialog.open)dialog.showModal();};el('cloudClose').onclick=()=>dialog.close();
  el('cloudConnect').onclick=async()=>{
    const nextRepo=repoInput.value.trim().replace(/^https:\/\/github\.com\//i,'').replace(/\/$/,'');const nextToken=tokenInput.value.trim();
    if(!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(nextRepo))return status('Enter the private repository as owner/name.',false);
    if(!nextToken.startsWith('github_pat_'))return status('Enter a fine-grained GitHub personal access token.',false);
    if(busy)return;generation++;repo=nextRepo;token=nextToken;branch='';cache=null;busy=true;status('Checking private repository…');
    try{await verifyRepo();safeWrite(localStorage,SETTINGS,repo);safeWrite(sessionStorage,SESSION,token);tokenInput.value='';remembered=false;if(el('cloudRemember').checked){try{await rememberConnection(repo,token);remembered=true;safeWrite(sessionStorage,SESSION,'');}catch{}}else await vault('delete').catch(()=>{});}
    catch(err){token='';branch='';safeWrite(sessionStorage,SESSION,'');status(err.message,false);return;}
    finally{busy=false;el('cloudConnect').disabled=false;}
    if(document.body.classList.contains('bankView'))menu();
    await sync();
  };
  el('cloudNow').onclick=()=>{if(document.body.classList.contains('bankView'))menu();sync();};
  el('cloudDisconnect').onclick=async()=>{if(busy)return;generation++;token='';branch='';cache=null;remembered=false;clearTimeout(timer);safeWrite(sessionStorage,SESSION,'');tokenInput.value='';try{await vault('delete');status('Disconnected. Local attempts and the private cloud backup are unchanged.',false);}catch{status('Disconnected for this session. Could not remove remembered storage; clear the site data or revoke the token in GitHub.',false);}};
  el('cloudCopy').onclick=async()=>{if(!token)return;try{await navigator.clipboard.writeText(token);status('Connection key copied. Paste it in Math Hub on your other laptop. Keep it private.');}catch{status('Clipboard permission is unavailable. Create a separate restricted key on the other laptop.');}};
  // Listen for archive actions, not pen input. The interval also catches direct IndexedDB saves.
  document.addEventListener('click',e=>{if(e.target.closest('#saveTry,#retryQ,#fresh,#pdf,#restore,#getAttempts,#home'))schedule();},true);
  document.addEventListener('change',e=>{if(e.target.closest('#archive,#restoreFile,#attemptFile'))schedule();},true);
  window.addEventListener('online',()=>schedule(2000));document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')schedule(2000);});
  setInterval(()=>{if(token&&document.visibilityState==='visible')sync();},75000);
  (async()=>{if(repo&&token){try{await rememberConnection(repo,token);remembered=true;safeWrite(sessionStorage,SESSION,'');}catch{}status('Connecting automatically…');schedule(1200);return;}try{const v=await rememberedConnection();if(v&&!token){repo=v.repo;token=v.token;repoInput.value=repo;remembered=true;status('Connecting automatically…');schedule(1200);return;}}catch{}if(!token)status('Not connected. Your attempts are still saved on this device.',false);})();
})();

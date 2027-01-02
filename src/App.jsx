import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { Zip, ZipPassThrough } from 'fflate';
import {
  Aperture, Images, Video, CalendarDays, Heart, Trash2, Upload,
  CloudUpload, HardDrive, Download, Sun, Moon, LogOut, LoaderCircle, X,
  ImagePlus, RefreshCw, Check, AlertCircle, Film, RotateCcw, ArrowUpRight,
  FolderOpen, FileArchive, ChevronLeft, ChevronRight, CheckSquare, FolderPlus, Folder, Link2, Copy, ExternalLink, Pencil,
  File as FileIcon, FileText, FileImage, FileVideo, Music, Archive, FileCode
} from 'lucide-react';

// Native builds point API traffic to the production API while media uploads go straight to Railway.
// This also keeps large upload payloads off the website hosting bandwidth meter.
const IS_ANDROID_APP = Capacitor.getPlatform() === 'android';
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '';
const WORKER_URL = import.meta.env.VITE_WORKER_URL || '/worker';
const apiUrl = (path) => new URL(path, API_BASE_URL || window.location.origin);
const LIBRARY_PAGE_SIZE = 500;
const MONTHS = ['Январь','Февраль','Март','Апрель','Май','Июнь','Июль','Август','Сентябрь','Октябрь','Ноябрь','Декабрь'];
const DAYS = ['Пн','Вт','Ср','Чт','Пт','Сб','Вс'];


function uploadWithProgress(url,form,token,onProgress){
  return new Promise((resolve,reject)=>{
    const xhr=new XMLHttpRequest();
    xhr.open('POST',url);
    xhr.setRequestHeader('Authorization','Bearer '+token);
    xhr.upload.onprogress=(event)=>{
      if(event.lengthComputable)onProgress?.(event.loaded,event.total);
    };
    xhr.onload=()=>{
      let data={};try{data=JSON.parse(xhr.responseText||'{}')}catch{}
      resolve({ok:xhr.status>=200&&xhr.status<300,status:xhr.status,json:async()=>data});
    };
    xhr.onerror=()=>reject(new Error('Соединение прервано во время загрузки.'));
    xhr.onabort=()=>reject(new Error('Загрузка отменена.'));
     xhr.ontimeout=()=>reject(new Error('Истекло время ожидания сети при передаче части файла.'));
    xhr.send(form);
  });
}


async function uploadMultipartParts({file,token,uploadId,partSize,endpoint,onProgress,errorLabel,retryDelay=800,partConcurrency=2}){
  const partCount=Math.ceil(file.size/partSize);
  const progressByPart=new Map();
  let nextPart=1,fatalError=null;
  const report=(partNumber,loaded)=>{
    progressByPart.set(partNumber,Math.max(0,Math.min(file.size-(partNumber-1)*partSize,Number(loaded)||0)));
    let loadedTotal=0;for(const value of progressByPart.values())loadedTotal+=value;
    onProgress?.({loaded:Math.min(file.size,loadedTotal),total:file.size,partNumber,partCount});
  };
  const uploadOne=async(partNumber)=>{
    const start=(partNumber-1)*partSize;
    const chunk=file.slice(start,Math.min(file.size,start+partSize));
    let lastError=null;
    for(let attempt=0;attempt<3;attempt++){
      try{
        const response=await uploadWithProgress(endpoint+'?id='+encodeURIComponent(uploadId)+'&partNumber='+partNumber,chunk,token,loaded=>report(partNumber,loaded));
        const data=await response.json().catch(()=>({}));
        if(!response.ok){
          const error=new Error(data.error||'Не удалось передать часть '+partNumber+' '+errorLabel+'.');
          if(response.status<500&&response.status!==408&&response.status!==429)error.noRetry=true;
          throw error;
        }
        report(partNumber,chunk.size);
        return;
      }catch(error){
        lastError=error;
        if(error.noRetry||attempt===2)break;
        await new Promise(resolve=>setTimeout(resolve,retryDelay*(attempt+1)));
      }
    }
    throw lastError||new Error('Не удалось передать часть '+partNumber+' '+errorLabel+'.');
  };
  const worker=async()=>{
    while(!fatalError){
      const partNumber=nextPart++;
      if(partNumber>partCount)return;
      try{await uploadOne(partNumber);}
      catch(error){fatalError=error;return;}
    }
  };
  await Promise.all(Array.from({length:Math.min(Math.max(1,Math.floor(partConcurrency)||2),partCount)},()=>worker()));
  if(fatalError)throw fatalError;
}

async function uploadMediaInChunks(file,token,metadata,onProgress,partConcurrency=2){
  const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
  // Reuse the same idempotency key on retries: Android WebView can close a request
  // even after Railway has created the multipart session.
  const clientUploadId=crypto.randomUUID();
  const initBody=JSON.stringify({uploadId:clientUploadId,fileName:file.name,size:file.size,mimeType:file.type,...metadata});
  let initResponse=null,initNetworkError=null;
  for(let attempt=0;attempt<4;attempt++){
    try{
      initResponse=await fetch(WORKER_URL+'/media-upload/init',{method:'POST',headers,body:initBody,cache:'no-store'});
      if(initResponse.ok||![408,429,499].includes(initResponse.status)&&initResponse.status<500)break;
      initNetworkError=new Error('Сервер временно недоступен (HTTP '+initResponse.status+').');
    }catch(error){initNetworkError=error;}
    if(attempt<3)await new Promise(resolve=>setTimeout(resolve,1500*(attempt+1)));
  }
  if(!initResponse)throw new Error('Не удалось связаться с сервером загрузки после нескольких попыток: '+(initNetworkError?.message||'ошибка сети'));
  const initData=await initResponse.json().catch(()=>({}));
  if(!initResponse.ok){const error=new Error(initData.error||initNetworkError?.message||'Не удалось начать загрузку файла.');if(initData.code==='DUPLICATE_FILE'||initData.duplicate===true){error.code='DUPLICATE_FILE';error.duplicate=true;}throw error;}
  const uploadId=initData.uploadId||clientUploadId,partSize=Number(initData.partSize)||20*1024*1024;
  let completionQueued=false;
  try{
    await uploadMultipartParts({file,token,uploadId,partSize,endpoint:WORKER_URL+'/media-upload/part',onProgress,errorLabel:'файла',partConcurrency});
    const completeResponse=await fetch(WORKER_URL+'/media-upload/complete',{method:'POST',headers,body:JSON.stringify({uploadId})});
    const completeData=await completeResponse.json().catch(()=>({}));
    if(!completeResponse.ok)throw new Error(completeData.error||'Не удалось передать файл на финальную обработку.');
    completionQueued=true;
    const jobId=completeData.jobId;
    if(!jobId)throw new Error('Сервер не вернул идентификатор финальной обработки.');
    const startedAt=Date.now();
    while(Date.now()-startedAt<30*60*1000){
      await new Promise(resolve=>setTimeout(resolve,2000));
      const statusResponse=await fetch(WORKER_URL+'/media-upload/status?id='+encodeURIComponent(jobId),{headers:{Authorization:'Bearer '+token},cache:'no-store'});
      const statusData=await statusResponse.json().catch(()=>({}));
      if(!statusResponse.ok)throw new Error(statusData.error||'Не удалось проверить завершение загрузки.');
      if(statusData.status==='completed')return {ok:true,mediaId:statusData.media_id||completeData.mediaId,thumbnailQueued:true};
      if(statusData.status==='failed')throw new Error(statusData.error||'Не удалось завершить сохранение файла.');
    }
    throw new Error('Файл передан, но его сохранение всё ещё обрабатывается. Подожди немного и обнови страницу — повторно загружать файл не нужно.');
  }catch(error){
    if(!completionQueued)await fetch(WORKER_URL+'/media-upload/abort',{method:'POST',headers,body:JSON.stringify({uploadId}),keepalive:true}).catch(()=>{});
    throw error;
  }
}

async function uploadArchiveInChunks(file,token,onProgress){
  const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
  const initResponse=await fetch(WORKER_URL+'/archive-upload/init',{method:'POST',headers,body:JSON.stringify({fileName:file.name,size:file.size})});
  const initData=await initResponse.json().catch(()=>({}));
  if(!initResponse.ok)throw new Error(initData.error||'Не удалось начать загрузку ZIP-архива.');
  const uploadId=initData.uploadId,partSize=Number(initData.partSize)||20*1024*1024;
  try{
    await uploadMultipartParts({file,token,uploadId,partSize,endpoint:WORKER_URL+'/archive-upload/part',onProgress,errorLabel:'архива',retryDelay:1000});
    const completeResponse=await fetch(WORKER_URL+'/archive-upload/complete',{method:'POST',headers,body:JSON.stringify({uploadId})});
    const completeData=await completeResponse.json().catch(()=>({}));
    if(!completeResponse.ok)throw new Error(completeData.error||'Не удалось завершить загрузку архива.');
    return completeData;
  }catch(error){
    await fetch(WORKER_URL+'/archive-upload/abort',{method:'POST',headers,body:JSON.stringify({uploadId}),keepalive:true}).catch(()=>{});
    throw error;
  }
}

function formatBytes(bytes=0) {
  const n=Number(bytes)||0;
  if(n<1024) return n+' Б';
  if(n<1024**2) return (n/1024).toFixed(0)+' КБ';
  if(n<1024**3) return (n/1024**2).toFixed(1)+' МБ';
  return (n/1024**3).toFixed(2)+' ГБ';
}
function dateLabel(value) {
  if(!value) return 'Дата неизвестна';
  const d=new Date(value);
  return Number.isNaN(d.getTime())?'Дата неизвестна':new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'long',year:'numeric'}).format(d);
}
function getCaptureDate(meta,file) {
  const raw=meta?.DateTimeOriginal || meta?.CreateDate || meta?.MediaCreateDate || meta?.ModifyDate;
  if(raw instanceof Date && !Number.isNaN(raw.getTime())) return raw.toISOString();
  if(typeof raw==='string') {
    const m=raw.match(/(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
    if(m) return new Date(Number(m[1]),Number(m[2])-1,Number(m[3]),Number(m[4]),Number(m[5]),Number(m[6])).toISOString();
    const d=new Date(raw); if(!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date(file.lastModified || Date.now()).toISOString();
}
async function videoCreationDate(file) {
  try {
    const chunks=[file.slice(0,1024*1024),file.slice(Math.max(0,file.size-4*1024*1024))];
    for(const chunk of chunks) {
      const buf=await chunk.arrayBuffer(), view=new DataView(buf), bytes=new Uint8Array(buf);
      for(let i=0;i<bytes.length-16;i++) {
        if(bytes[i]===109&&bytes[i+1]===118&&bytes[i+2]===104&&bytes[i+3]===100) {
          const version=bytes[i+4], offset=i+8;
          const seconds=version===1 ? Number(view.getBigUint64(offset,false)) : view.getUint32(offset,false);
          const ms=(seconds-2082844800)*1000;
          const d=new Date(ms);
          if(d.getUTCFullYear()>=1980&&d.getUTCFullYear()<=2100) return d.toISOString();
        }
      }
    }
  } catch {}
  return new Date(file.lastModified || Date.now()).toISOString();
}
async function readFileMetadata(file) {
  if(file.type.startsWith('video/')) {
    let duration=null,width=null,height=null;
    const url=URL.createObjectURL(file);
    try {
      const video=document.createElement('video'); video.preload='metadata'; video.src=url;
      await new Promise((resolve,reject)=>{video.onloadedmetadata=resolve;video.onerror=reject;});
      duration=Number.isFinite(video.duration)?video.duration:null;width=video.videoWidth;height=video.videoHeight;
    } catch {} finally { URL.revokeObjectURL(url); }
    return {captureAt:await videoCreationDate(file),duration,width,height,cameraMake:null,cameraModel:null};
  }
  return {captureAt:new Date(file.lastModified||Date.now()).toISOString(),duration:null,width:null,height:null,cameraMake:null,cameraModel:null};
}
async function makeThumbnail(file,isVideo) {
  let bitmap=null,url=null,video=null;
  try {
    let source;
    if(isVideo) {
      url=URL.createObjectURL(file); video=document.createElement('video');video.muted=true;video.playsInline=true;video.preload='metadata';video.src=url;
      await new Promise((resolve,reject)=>{video.onloadeddata=resolve;video.onerror=reject;});
      try { video.currentTime=Math.max(0,Math.min(5,Math.max(0,(video.duration||5)-0.15))); await new Promise(resolve=>{video.onseeked=resolve;setTimeout(resolve,1600);}); } catch {}
      source=video;
    } else { bitmap=await createImageBitmap(file);source=bitmap; }
    const sw=source.videoWidth||source.width,sh=source.videoHeight||source.height;
    if(!sw||!sh) return null;
    const scale=Math.min(1,480/Math.max(sw,sh)),canvas=document.createElement('canvas');
    canvas.width=Math.max(1,Math.round(sw*scale));canvas.height=Math.max(1,Math.round(sh*scale));
    canvas.getContext('2d',{alpha:false}).drawImage(source,0,0,canvas.width,canvas.height);
    return await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',0.78));
  } catch { return null; }
  finally { bitmap?.close?.();if(url)URL.revokeObjectURL(url); }
}

export default function App() {
  const [theme,setTheme]=useState(()=>{try{return localStorage.getItem('oriant-photos-theme')||'light'}catch{return 'light'}});
  const [session,setSession]=useState(null),[authLoading,setAuthLoading]=useState(true);
  const [password,setPassword]=useState(''),[authError,setAuthError]=useState('');
  const [view,setView]=useState('all'),[type,setType]=useState('all'),[activeTab,setActiveTab]=useState('library');
  const [items,setItems]=useState([]),[stats,setStats]=useState(null),[loading,setLoading]=useState(false),[totalItems,setTotalItems]=useState(0),[page,setPage]=useState(0),[totalPages,setTotalPages]=useState(1);
  const [uploading,setUploading]=useState(false),[uploadText,setUploadText]=useState(''),[uploadProgress,setUploadProgress]=useState(0),[uploadTransfer,setUploadTransfer]=useState(null),[uploadSummary,setUploadSummary]=useState(null),[uploadFileProgress,setUploadFileProgress]=useState([]),[uploadSpeed,setUploadSpeed]=useState(0);
  const [error,setError]=useState(''),[notice,setNotice]=useState(''),[selected,setSelected]=useState(null),[renameOpen,setRenameOpen]=useState(false),[renameValue,setRenameValue]=useState(''),[renameBusy,setRenameBusy]=useState(false);
  const [month,setMonth]=useState(new Date().getMonth()),[year,setYear]=useState(new Date().getFullYear()),[selectedDay,setSelectedDay]=useState(null);
  const [mobileNav,setMobileNav]=useState(false),[settingsOpen,setSettingsOpen]=useState(false),[previewUrl,setPreviewUrl]=useState(null);
  const [selectedIds,setSelectedIds]=useState([]),[selectedDate,setSelectedDate]=useState(()=>new Date().toISOString().slice(0,10)),[bulkBusy,setBulkBusy]=useState(false),[archiveProgress,setArchiveProgress]=useState(null);
  const [folders,setFolders]=useState([]),[currentFolder,setCurrentFolder]=useState(null),[folderItems,setFolderItems]=useState([]),[folderName,setFolderName]=useState(''),[folderDialog,setFolderDialog]=useState(false),[folderPicker,setFolderPicker]=useState(false),[folderShareLink,setFolderShareLink]=useState(''),[addSelectionAfterCreate,setAddSelectionAfterCreate]=useState(false),[publicFolder,setPublicFolder]=useState(null),[publicLoading,setPublicLoading]=useState(false),[publicError,setPublicError]=useState(''),[publicSelected,setPublicSelected]=useState(null),[publicArchiveBusy,setPublicArchiveBusy]=useState(false);
  const [driveFolder,setDriveFolder]=useState(null),[driveFolders,setDriveFolders]=useState([]),[driveItems,setDriveItems]=useState([]),[driveFolderDialog,setDriveFolderDialog]=useState(false),[driveFolderName,setDriveFolderName]=useState(''),[driveUploading,setDriveUploading]=useState(false),[driveUploadProgress,setDriveUploadProgress]=useState({done:0,total:0,current:'',loaded:0,size:0}),[driveFileProgress,setDriveFileProgress]=useState([]),[driveUploadSpeed,setDriveUploadSpeed]=useState(0);
  const [driveActionItem,setDriveActionItem]=useState(null),[driveRenameValue,setDriveRenameValue]=useState(''),[driveMoveOpen,setDriveMoveOpen]=useState(false),[driveBusy,setDriveBusy]=useState(false);
  const suppressOpenRef=useRef(false),modalTouchRef=useRef(null),loadRequestRef=useRef(0),longPressTimerRef=useRef(null),longPressTriggeredRef=useRef(false);
  const pageOffsetsRef=useRef([0]);
  const [hasMorePages,setHasMorePages]=useState(false);
  const inputRef=useRef(null),zipInputRef=useRef(null),driveInputRef=useRef(null);
  const token=session?.access_token;
  useEffect(()=>{document.documentElement.dataset.theme=theme;try{localStorage.setItem('oriant-photos-theme',theme)}catch{}},[theme]);
  useEffect(()=>{try{const saved=localStorage.getItem('oriant-photos-session');if(saved){const parsed=JSON.parse(saved);if(parsed?.access_token)setSession(parsed);}}catch{}setAuthLoading(false);},[]);

  const api=useCallback(async(action,body={},method='POST',params={})=>{
    const url=apiUrl('/api/media');
    if(method==='GET') Object.entries(params).forEach(([k,v])=>url.searchParams.set(k,String(v)));
    const response=await fetch(url,{method,headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},...(method==='POST'?{body:JSON.stringify({action,...body})}:{})});
    const data=await response.json().catch(()=>({}));
    if(!response.ok) throw new Error(data.error||'Ошибка запроса');
    return data;
  },[token]);

  useEffect(()=>{const shareToken=new URLSearchParams(window.location.search).get('share');if(!shareToken)return;let active=true;setPublicLoading(true);fetch(apiUrl('/api/public-folder?token='+encodeURIComponent(shareToken))).then(async response=>{const data=await response.json().catch(()=>({}));if(!response.ok)throw new Error(data.error||'Не удалось открыть папку.');if(active)setPublicFolder({...data,items:(data.items||[]).map(item=>({...item,download_url:new URL(item.download_url,API_BASE_URL||window.location.origin).href,open_url:item.open_url?new URL(item.open_url,API_BASE_URL||window.location.origin).href:item.open_url}))});}).catch(error=>{if(active)setPublicError(error.message);}).finally(()=>{if(active)setPublicLoading(false);});return()=>{active=false;}},[]);
  const loadFolders=useCallback(async()=>{if(!token)return;try{const data=await api('folders');setFolders(data.folders||[]);}catch(e){setError(e.message);}},[token,api]);
  useEffect(()=>{if(token&&(activeTab==='folders'||activeTab==='library'))loadFolders();},[activeTab,token,loadFolders]);
  useEffect(()=>{if(token&&(activeTab==='files'||activeTab==='library'))loadDriveFolder(null);},[activeTab,token]);
  async function createFolder(){const name=folderName.trim();if(!name)return;try{const data=await api('create-folder',{name});setFolderName('');setFolderDialog(false);await loadFolders();if(data.folder){if(addSelectionAfterCreate&&selectedIds.length){const added=await api('folder-add',{folderId:data.folder.id,mediaIds:selectedIds});notify('Папка создана · добавлено файлов: '+added.added);setSelectedIds([]);setAddSelectionAfterCreate(false);}else{setCurrentFolder(data.folder);const content=await api('folder-items',{folderId:data.folder.id});setFolderItems(content.items||[]);notify('Папка создана');}}}catch(e){setError(e.message);}}
  async function openFolder(folder){try{const data=await api('folder-items',{folderId:folder.id});setCurrentFolder(data.folder);setFolderItems(data.items||[]);setFolderShareLink(data.folder.share_token?'https://oriant-photos.vercel.app/?share='+data.folder.share_token:'');setSelectedIds([]);}catch(e){setError(e.message);}}
  async function loadDriveFolder(folderId=null){try{const data=await api('file-items',{folderId});setDriveFolder(data.folder||null);setDriveFolders(data.folders||[]);setDriveItems(data.items||[]);}catch(e){setError(e.message||'Не удалось открыть файлы.');}}
  async function createDriveFolder(){const name=driveFolderName.trim();if(!name)return;try{const data=await api('file-create-folder',{name,parentId:driveFolder?.id||null});setDriveFolderDialog(false);setDriveFolderName('');await loadDriveFolder(data.folder.id);notify('Папка создана');}catch(e){setError(e.message||'Не удалось создать папку.');}}
  async function uploadDriveFiles(fileList){
    const files=Array.from(fileList||[]);if(!files.length||!token||driveUploading)return;
    if(files.length>500){setError('За одну загрузку можно выбрать не более 500 файлов.');return;}
    const targetFolderId=driveFolder?.id||null,totalBytes=files.reduce((sum,file)=>sum+file.size,0);setDriveUploading(true);setDriveUploadProgress({done:0,total:files.length,current:files[0]?.name||'',loaded:0,size:files[0]?.size||0,totalBytes,transferred:0});setDriveFileProgress(files.map((file,id)=>({id,name:file.name,size:file.size,loaded:0,status:'В очереди'})));setDriveUploadSpeed(0);setError('');
    let done=0,failed=0,next=0,transferred=0,lastAt=Date.now(),lastBytes=0;
    const uploadOne=async(file,index)=>{try{
      if(!file.size)throw new Error('Файл пустой.');
      const partConcurrency=IS_ANDROID_APP?2:(files.length===1?8:files.length<=4?4:2);
      const created=await uploadMediaInChunks(file,token,{purpose:'drive'},({loaded})=>{const currentLoaded=Math.min(file.size,Number(loaded)||0);setDriveUploadProgress(current=>({...current,current:file.name,loaded:currentLoaded,size:file.size,transferred:transferred+currentLoaded}));setDriveFileProgress(current=>current.map(item=>item.id===index?{...item,loaded:currentLoaded,status:'Загружается'}:item));const now=Date.now();if(now-lastAt>450){const total=transferred+currentLoaded;setDriveUploadSpeed(Math.max(0,total-lastBytes)/Math.max(.001,(now-lastAt)/1000));lastAt=now;lastBytes=total;}},partConcurrency);
      await api('file-add',{mediaId:created.mediaId,folderId:targetFolderId});done++;transferred+=file.size;setDriveFileProgress(current=>current.map(item=>item.id===index?{...item,loaded:file.size,status:'Завершён'}:item));
    }catch(e){failed++;setDriveFileProgress(current=>current.map(item=>item.id===index?{...item,status:'Ошибка'}:item));setError(file.name+': '+(e.message||'Ошибка загрузки.'));}
    finally{setDriveUploadProgress(current=>({...current,done:current.done+1,current:file.name,transferred}));}};
    const runner=async()=>{while(true){const index=next++;if(index>=files.length)return;await uploadOne(files[index],index);}};
    await Promise.all(Array.from({length:Math.min(IS_ANDROID_APP?1:4,files.length)},runner));
    setDriveUploading(false);setDriveUploadSpeed(0);await loadDriveFolder(targetFolderId);try{setStats(await api('stats'));}catch{}notify('Загружено файлов: '+done+(failed?' · ошибок: '+failed:''));
  }
  async function shareDriveFile(item){try{const data=await api('file-share',{mediaId:item.id});await navigator.clipboard.writeText(data.share_url);notify('Ссылка на файл скопирована');}catch(e){setError(e.message||'Не удалось создать ссылку.');}}
  async function unshareDriveFile(item){try{await api('file-unshare',{mediaId:item.id});setDriveActionItem(null);notify('Публичная ссылка отключена');}catch(e){setError(e.message||'Не удалось отключить ссылку.');}}
  async function downloadDriveFile(item){try{const data=await api('download',{mediaId:item.id});const link=document.createElement('a');link.href=data.url;link.download=item.original_name||'file';document.body.appendChild(link);link.click();link.remove();}catch(e){setError(e.message||'Не удалось скачать файл.');}}
  async function renameDriveFile(){if(!driveActionItem||!driveRenameValue.trim())return;setDriveBusy(true);try{await api('rename-file',{mediaId:driveActionItem.id,originalName:driveRenameValue.trim()});setDriveActionItem(null);await loadDriveFolder(driveFolder?.id||null);notify('Файл переименован');}catch(e){setError(e.message||'Не удалось переименовать файл.');}finally{setDriveBusy(false);}}
  async function moveDriveFile(folderId){if(!driveActionItem)return;setDriveBusy(true);try{await api('file-add',{mediaId:driveActionItem.id,folderId:folderId||null});setDriveMoveOpen(false);setDriveActionItem(null);await loadDriveFolder(driveFolder?.id||null);try{setStats(await api('stats'));}catch{}notify(folderId?'Файл перемещён в папку':'Файл перемещён в корень раздела');}catch(e){setError(e.message||'Не удалось переместить файл.');}finally{setDriveBusy(false);}}
  async function moveDriveFileToLibrary(){if(!driveActionItem)return;setDriveBusy(true);try{await api('file-to-library',{mediaId:driveActionItem.id});setDriveActionItem(null);await loadDriveFolder(driveFolder?.id||null);try{setStats(await api('stats'));}catch{}notify('Фото или видео перемещено в медиатеку');}catch(e){setError(e.message||'В медиатеку можно переместить только фото и видео.');}finally{setDriveBusy(false);}}
  async function deleteDriveFile(item){if(!window.confirm('Удалить файл «'+item.original_name+'»? Он будет перемещён в корзину медиатеки.'))return;try{await api('trash',{mediaId:item.id});await loadDriveFolder(driveFolder?.id||null);try{setStats(await api('stats'));}catch{}notify('Файл перемещён в корзину');}catch(e){setError(e.message||'Не удалось удалить файл.');}}
  async function deleteDriveFolder(folder){if(!window.confirm('Удалить папку «'+folder.name+'»? Вложенные папки удалятся, файлы останутся в разделе «Файлы».'))return;try{await api('file-delete-folder',{folderId:folder.id});await loadDriveFolder(driveFolder?.id||null);try{setStats(await api('stats'));}catch{}notify('Папка удалена');}catch(e){setError(e.message||'Не удалось удалить папку.');}}

  async function shareFolder(folder){try{const data=await api('folder-share',{folderId:folder.id});setFolderShareLink(data.share_url);if(currentFolder?.id!==folder.id){const content=await api('folder-items',{folderId:folder.id});setCurrentFolder(content.folder);setFolderItems(content.items||[]);}await loadFolders();}catch(e){setError(e.message);}}
  async function disableFolderShare(folder){try{await api('folder-unshare',{folderId:folder.id});setFolderShareLink('');await loadFolders();notify('Публичная ссылка отключена');}catch(e){setError(e.message);}}
  async function deleteFolder(folder){if(!window.confirm('Удалить папку «'+folder.name+'»? Файлы останутся в медиатеке.'))return;try{await api('folder-delete',{folderId:folder.id});if(currentFolder?.id===folder.id){setCurrentFolder(null);setFolderItems([]);}await loadFolders();notify('Папка удалена');}catch(e){setError(e.message);}}
  async function addSelectedToFolder(folderId){try{const data=await api('folder-add',{folderId,mediaIds:selectedIds});notify('Добавлено в папку: '+data.added);setSelectedIds([]);setFolderPicker(false);await loadFolders();}catch(e){setError(e.message);}}
  async function removeFromFolder(mediaId){try{await api('folder-remove',{folderId:currentFolder.id,mediaId});setFolderItems(items=>items.filter(item=>item.id!==mediaId));await loadFolders();}catch(e){setError(e.message);}}
  async function downloadPublicFolderZip(){
    if(!publicFolder?.items?.length||publicArchiveBusy)return;
    setPublicArchiveBusy(true);
    try{
      const chunks=[];let resolveZip,rejectZip;
      const finished=new Promise((resolve,reject)=>{resolveZip=resolve;rejectZip=reject;});
      const zip=new Zip((error,data,final)=>{if(error){rejectZip(error);return;}if(data?.length)chunks.push(data);if(final)resolveZip();});
      const usedNames=new Set();
      for(let index=0;index<publicFolder.items.length;index++){
        const item=publicFolder.items[index];
        const response=await fetch(item.download_url);
        if(!response.ok)throw new Error('Не удалось скачать файл: '+item.original_name);
        let filename=item.original_name||('file-'+(index+1));
        if(usedNames.has(filename)){const dot=filename.lastIndexOf('.');const base=dot>0?filename.slice(0,dot):filename;const ext=dot>0?filename.slice(dot):'';let suffix=2;while(usedNames.has(base+' ('+suffix+')'+ext))suffix++;filename=base+' ('+suffix+')'+ext;}
        usedNames.add(filename);
        const entry=new ZipPassThrough(filename);zip.add(entry);
        const reader=response.body?.getReader();
        if(reader){while(true){const {done,value}=await reader.read();if(done){entry.push(new Uint8Array(0),true);break;}entry.push(value,false);}}
        else entry.push(new Uint8Array(await response.arrayBuffer()),true);
      }
      zip.end();await finished;
      const blob=new Blob(chunks,{type:'application/zip'}),url=URL.createObjectURL(blob),link=document.createElement('a');
      link.href=url;link.download=(publicFolder.folder.name||'oriant-photos').replace(/[\\/:*?"<>|]+/g,'_')+'.zip';document.body.appendChild(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);
    }catch(error){setPublicError(error.message||'Не удалось подготовить ZIP-архив.');}
    finally{setPublicArchiveBusy(false);}
  }
  const shareTokenInUrl=new URLSearchParams(window.location.search).get('share');
    useEffect(()=>{let active=true,timer=null;setPreviewUrl(null);if(selected&&token){const loadPreview=async()=>{try{const data=await api('preview',{mediaId:selected.id});if(!active)return;if(data.processing){timer=setTimeout(loadPreview,15000);return;}setPreviewUrl(data.url);}catch(e){if(active)setError(e.message);}};loadPreview();}return()=>{active=false;if(timer)clearTimeout(timer);}},[selected?.id,token,api]);

  const load=useCallback(async()=>{
    if(!token){setItems([]);setStats(null);return;}
    const requestId=++loadRequestRef.current;
    setLoading(true);setError('');
    try {
      if(page===0)pageOffsetsRef.current=[0];
      const offset=pageOffsetsRef.current[page]??(page*LIBRARY_PAGE_SIZE);
      const params={view,limit:LIBRARY_PAGE_SIZE,offset};
      if(type!=='all'&&view==='all')params.type=type;
      const [list,summary]=await Promise.all([api('',{},'GET',params),api('stats',{},'POST')]);
      if(requestId!==loadRequestRef.current)return;
      pageOffsetsRef.current[page+1]=Number(list.nextOffset??(offset+(list.items||[]).length));
      pageOffsetsRef.current.length=page+2;
      const morePages=Boolean(list.hasMore);
      const total=Number(list.total)||0;
      setHasMorePages(morePages);
      setTotalPages(Math.max(page+1,Math.ceil(total/LIBRARY_PAGE_SIZE)));
      setItems(list.items||[]);setTotalItems(total);setStats(summary);
    } catch(e){if(requestId===loadRequestRef.current)setError(e.message);}
    finally{if(requestId===loadRequestRef.current)setLoading(false);}
  },[token,view,type,page,api]);
  useEffect(()=>{load()},[load]);
  useEffect(()=>{window.scrollTo({top:0,behavior:'smooth'});},[page]);

  const refresh=()=>load();
  const notify=(message)=>{setNotice(message);setTimeout(()=>setNotice(''),4200);};
  async function signIn(e){
    e.preventDefault();setAuthError('');
    try{
      const response=await fetch(apiUrl('/api/login'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password})});
      const data=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(data.error||'Не удалось войти.');
      const nextSession={access_token:data.token,user:{email:'Oriant'}};
      localStorage.setItem('oriant-photos-session',JSON.stringify(nextSession));
      setSession(nextSession);setPassword('');
    }catch(err){setAuthError(err.message||'Неверный пароль.');}
  }
  async function signOut(){localStorage.removeItem('oriant-photos-session');setSession(null);setItems([]);setStats(null);}

  async function uploadFiles(fileList,targetFolderId=null){
    const files=Array.from(fileList||[]);if(!files.length||!token)return;
    if(files.length>500){setError('За одну загрузку можно выбрать не более 500 файлов. Сейчас выбрано: '+files.length+'.');return;}
    if(!targetFolderId)setActiveTab('upload');setUploadSummary(null);setUploading(true);setUploadProgress(0);setError('');
    const totalBytes=files.reduce((sum,file)=>sum+(Number(file.size)||0),0);
    let completedBytes=0,processed=0,done=0,failed=0,skipped=0,ignored=0,nextIndex=0,activeCount=0;
    const progressByFile=new Map(),duplicateNames=new Set();
    let lastSpeedAt=Date.now(),lastSpeedBytes=0,lastSpeedUpdate=0;
    setUploadSpeed(0);setUploadFileProgress(files.map((file,index)=>({id:index,name:file.name,size:file.size,loaded:0,status:'В очереди'})));
    setUploadTransfer({loaded:0,total:totalBytes,currentFile:files[0]?.name||'',fileLoaded:0,fileTotal:files[0]?.size||0,partNumber:0,partCount:0});
    const updateTransfer=(index,file,loaded,partNumber=0,partCount=0)=>{
      progressByFile.set(index,Math.max(0,Math.min(file.size,Number(loaded)||0)));
      let loadedTotal=completedBytes;for(const value of progressByFile.values())loadedTotal+=value;
      setUploadTransfer({loaded:Math.min(totalBytes,loadedTotal),total:totalBytes,currentFile:file.name,fileLoaded:progressByFile.get(index)||0,fileTotal:file.size,partNumber,partCount});
      setUploadFileProgress(current=>current.map(item=>item.id===index?{...item,loaded:progressByFile.get(index)||0,status:'Загружается'}:item));
      const now=Date.now();if(now-lastSpeedUpdate>450){const elapsed=(now-lastSpeedAt)/1000;const delta=Math.max(0,loadedTotal-lastSpeedBytes);if(elapsed>0){setUploadSpeed(delta/elapsed);}lastSpeedAt=now;lastSpeedBytes=loadedTotal;lastSpeedUpdate=now;}
    };
    const updateStage=()=>{
      setUploadText('Передача файлов на сервер');
    };
    try{
      const eligibleNames=files.filter(file=>file.type.startsWith('image/')||file.type.startsWith('video/')).map(file=>file.name);
      if(eligibleNames.length){
        setUploadText('Проверка дубликатов: '+eligibleNames.length+' файлов');
        const duplicateCheck=await api('check-duplicates',{fileNames:eligibleNames});
        for(const name of (duplicateCheck.duplicates||[]))duplicateNames.add(String(name).toLowerCase());
      }
    }catch(error){
      setError('Не удалось проверить дубликаты: '+(error.message||'ошибка сервера'));
      setUploading(false);
      return;
    }
    const processFile=async(index)=>{
      const file=files[index];let mediaId=null,fileTransferred=0,fileStatus='Завершён';
      activeCount++;
      const reportTransfer=({loaded=0,partNumber=0,partCount=0})=>{
        fileTransferred=Math.min(file.size,Number(loaded)||0);
        updateTransfer(index,file,fileTransferred,partNumber,partCount);
      };
      try{
        const isZip=file.name.toLowerCase().endsWith('.zip');
        if(isZip&&file.size>25*1024**3)throw new Error(file.name+': ZIP-архив больше 25 ГБ.');
        if(isZip){
          if(!WORKER_URL)throw new Error('Сервис загрузки не настроен.');
          updateStage('Передача ZIP-архива: '+file.name);
          const archiveResult=await uploadArchiveInChunks(file,token,reportTransfer);
          updateStage('Архив загружен, идёт распаковка: '+file.name);
          let jobStatus=null;
          for(let attempt=0;attempt<360;attempt++){
            await new Promise(resolve=>setTimeout(resolve,2000));
            const statusResponse=await fetch(WORKER_URL+'/archive-job?id='+encodeURIComponent(archiveResult.jobId),{headers:{Authorization:'Bearer '+token}});
            const statusData=await statusResponse.json().catch(()=>({}));
            if(!statusResponse.ok)throw new Error(statusData.error||'Не удалось проверить статус распаковки.');
            if(statusData.status==='completed'){jobStatus=statusData;break;}
            if(statusData.status==='failed')throw new Error(statusData.error||'Отдельный воркер не смог распаковать архив.');
            updateStage('Воркер распаковывает архив: '+file.name+' · '+(attempt+1)*2+' сек.');
          }
          if(!jobStatus)throw new Error('Архив принят сервером и продолжает обрабатываться. Его можно проверить позже в библиотеке.');
          done+=Number(jobStatus.result?.uploaded||0);skipped+=Number(jobStatus.result?.skipped||0);failed+=Number(jobStatus.result?.failed||0);ignored+=Number(jobStatus.result?.ignored||0);
          fileTransferred=file.size;
          return;
        }
        if(!file.type.startsWith('image/')&&!file.type.startsWith('video/'))throw new Error(file.name+': неподдерживаемый формат.');
        if(duplicateNames.has(file.name.normalize('NFKC').replace(/[^\p{L}\p{N}._-]+/gu,'_').slice(0,140).toLowerCase())){
          skipped++;fileTransferred=file.size;fileStatus='Дубликат';return;
        }
        updateStage('Подготовка: '+file.name);
        const meta=await readFileMetadata(file);
        if(!WORKER_URL)throw new Error('Сервис загрузки не настроен.');
        updateStage('Загрузка частями: '+file.name);
        const partConcurrency=IS_ANDROID_APP?2:(files.length===1?8:files.length<=4?4:2);
        const created=await uploadMediaInChunks(file,token,{captureAt:meta.captureAt,lastModified:file.lastModified||Date.now(),width:meta.width||'',height:meta.height||'',duration:meta.duration||'',cameraMake:meta.cameraMake||'',cameraModel:meta.cameraModel||''},reportTransfer,partConcurrency);
        mediaId=created.mediaId;
        if(targetFolderId&&mediaId)await api('folder-add',{folderId:targetFolderId,mediaIds:[mediaId]});
        const highResolutionVideo=file.type.startsWith('video/')&&created.thumbnailQueued===true;
        updateStage((highResolutionVideo?'Видео загружено, миниатюра готовится в фоне: ':'Создание миниатюры: ')+file.name);
        try{
          const thumb=highResolutionVideo?null:await makeThumbnail(file,file.type.startsWith('video/'));
          if(thumb){
            const thumbForm=new FormData();
            thumbForm.append('media_id',mediaId);
            thumbForm.append('file_name',file.name+'.jpg');
            thumbForm.append('mime_type','image/jpeg');
            thumbForm.append('size',String(thumb.size));
            thumbForm.append('file',thumb,'thumbnail.jpg');
            const thumbResponse=await fetch(WORKER_URL+'/thumbnail',{method:'POST',headers:{Authorization:'Bearer '+token},body:thumbForm});
            if(!thumbResponse.ok)throw new Error('Не удалось сохранить миниатюру.');
          }
        }catch(thumbError){console.warn('Thumbnail generation skipped:',thumbError);}
        fileTransferred=file.size;
        done++;
      }catch(e){
        if(e.code==='DUPLICATE_FILE'||e.duplicate===true){
          fileTransferred=file.size;fileStatus='Дубликат';skipped++;
        }else{
          fileStatus='Ошибка';
          if(mediaId){try{await api('cancel-upload',{mediaId})}catch{}}
          failed++;setError(file.name+': '+(e.message||'Неизвестная ошибка загрузки.'));
        }
      }finally{
        completedBytes+=fileTransferred;
        progressByFile.delete(index);
        setUploadFileProgress(current=>current.map(item=>item.id===index?{...item,loaded:fileTransferred,status:fileStatus}:item));
        processed++;
        activeCount--;
        let loadedTotal=completedBytes;for(const value of progressByFile.values())loadedTotal+=value;
        setUploadProgress(Math.round(processed/files.length*100));
        setUploadTransfer({loaded:Math.min(totalBytes,loadedTotal),total:totalBytes,currentFile:file.name,fileLoaded:file.size,fileTotal:file.size,partNumber:0,partCount:0});
      }
    };
    const worker=async()=>{
      while(true){
        const index=nextIndex++;
        if(index>=files.length)return;
        await processFile(index);
      }
    };
    await Promise.all(Array.from({length:Math.min(4,files.length)},()=>worker()));
    setUploading(false);setUploadText('');setUploadSpeed(0);setUploadSummary({done,skipped,failed,ignored,total:files.length});
    if(done||skipped||failed||ignored)notify('Добавлено: '+done+' · пропущено дублей: '+skipped+(ignored?' · неподдерживаемых: '+ignored:'')+(failed?' · ошибок: '+failed:''));
    await load();
    if(targetFolderId){try{const folderData=await api('folder-items',{folderId:targetFolderId});setFolderItems(folderData.items||[]);}catch(e){setError(e.message||'Не удалось обновить папку после загрузки.');}}
  }

  function toggleSelected(id){
    setSelectedIds(current=>current.includes(id)?current.filter(x=>x!==id):[...current,id]);
  }
  async function bulkAction(name){
    const ids=[...selectedIds];if(!ids.length||bulkBusy)return;
    setBulkBusy(true);setError('');
    try{
      if(name==='download'){
        const sourceItems=currentFolder?folderItems:items;
        const selectedItems=ids.map(id=>sourceItems.find(x=>x.id===id)).filter(Boolean);
        const archiveTotal=selectedItems.reduce((sum,item)=>sum+Number(item.file_size_bytes||0),0);
        let archiveLoaded=0;
        setArchiveProgress({loaded:0,total:archiveTotal,current:'Подготовка архива'});
        const chunks=[];let resolveZip,rejectZip;
        const zipFinished=new Promise((resolve,reject)=>{resolveZip=resolve;rejectZip=reject;});
        const zip=new Zip((error,data,final)=>{if(error){rejectZip(error);return;}if(data?.length)chunks.push(data);if(final)resolveZip();});
        const usedNames=new Set();
        for(let index=0;index<selectedItems.length;index++){
          const item=selectedItems[index];
          setArchiveProgress({loaded:archiveLoaded,total:archiveTotal,current:item.original_name||('Файл '+(index+1))});
          const link=await api('download',{mediaId:item.id});
          const response=await fetch(link.url);
          if(!response.ok)throw new Error('Не удалось скачать файл: '+item.original_name);
          let filename=item.original_name||('file-'+(index+1));
          if(usedNames.has(filename)){const dot=filename.lastIndexOf('.');const base=dot>0?filename.slice(0,dot):filename;const ext=dot>0?filename.slice(dot):'';let suffix=2;while(usedNames.has(base+' ('+suffix+')'+ext))suffix++;filename=base+' ('+suffix+')'+ext;}
          usedNames.add(filename);
          const entry=new ZipPassThrough(filename);zip.add(entry);
          const reader=response.body?.getReader();
          if(reader){while(true){const {done,value}=await reader.read();if(done){entry.push(new Uint8Array(0),true);break;}entry.push(value,false);archiveLoaded+=value.byteLength;setArchiveProgress({loaded:Math.min(archiveLoaded,archiveTotal),total:archiveTotal,current:item.original_name||('Файл '+(index+1))});}}
          else {const data=new Uint8Array(await response.arrayBuffer());entry.push(data,true);archiveLoaded+=data.byteLength;setArchiveProgress({loaded:Math.min(archiveLoaded,archiveTotal),total:archiveTotal,current:item.original_name||('Файл '+(index+1))});}
        }
        zip.end();await zipFinished;
        setArchiveProgress({loaded:archiveTotal,total:archiveTotal,current:'Архив готов'});
        const blob=new Blob(chunks,{type:'application/zip'}),url=URL.createObjectURL(blob),anchor=document.createElement('a');
        anchor.href=url;anchor.download='oriant-photos-'+new Date().toISOString().slice(0,10)+'.zip';document.body.appendChild(anchor);anchor.click();anchor.remove();
        setTimeout(()=>URL.revokeObjectURL(url),60000);
        notify('Архив готов: '+selectedItems.length+' файлов');
      }else if(name==='delete-permanently'){
        if(!window.confirm('Удалить навсегда выбранные файлы ('+ids.length+')? Это действие нельзя отменить.'))return;
        const result=await api('bulk-delete-permanently',{mediaIds:ids});
        notify('Удалено навсегда: '+(result.deleted||0));
        setSelectedIds([]);await load();
      }else if(name==='remove-from-folder'){
        if(!currentFolder)throw new Error('Сначала открой папку.');
        await Promise.all(ids.map(mediaId=>api('folder-remove',{folderId:currentFolder.id,mediaId})));
        setFolderItems(current=>current.filter(item=>!ids.includes(item.id)));
        setSelectedIds([]);
        await loadFolders();
        notify('Убрано из папки: '+ids.length);
      }else if(name==='move-date'){
        if(!selectedDate)throw new Error('Выбери дату для переноса.');
        const captureAt=new Date(selectedDate+'T12:00:00').toISOString();
        await api('bulk-move-date',{mediaIds:ids,captureAt});
        notify('Дата изменена у файлов: '+ids.length);
        setSelectedIds([]);await load();
        if(currentFolder){const folderData=await api('folder-items',{folderId:currentFolder.id});setFolderItems(folderData.items||[]);}
      }else{
        await api(name==='favorite'?'bulk-favorite':'bulk-trash',{mediaIds:ids});
        notify(name==='favorite'?'Добавлено в избранное: '+ids.length:'Перемещено в корзину: '+ids.length);
        setSelectedIds([]);await load();
      }
    }catch(e){setError(e.message||'Не удалось выполнить действие.');}
    finally{setBulkBusy(false);if(name==='download')setTimeout(()=>setArchiveProgress(null),5000);}
  }
  function handleModalTouchStart(e){modalTouchRef.current={x:e.touches[0].clientX,y:e.touches[0].clientY};}
  function handleModalTouchEnd(e){
    if(!modalTouchRef.current)return;
    const dx=e.changedTouches[0].clientX-modalTouchRef.current.x,dy=e.changedTouches[0].clientY-modalTouchRef.current.y;
    modalTouchRef.current=null;
    if(Math.abs(dx)>55&&Math.abs(dx)>Math.abs(dy)*1.25)moveSelected(dx<0?1:-1);
  }
  function startRename(item){setRenameValue(item.original_name||'');setRenameOpen(true);}
  async function saveRename(){
    const name=renameValue.trim();
    if(!selected||!name||renameBusy)return;
    setRenameBusy(true);
    try{
      const data=await api('rename-file',{mediaId:selected.id,originalName:name});
      const updated={...selected,original_name:data.original_name};
      setSelected(updated);
      setItems(current=>current.map(item=>item.id===updated.id?{...item,original_name:updated.original_name}:item));
      setFolderItems(current=>current.map(item=>item.id===updated.id?{...item,original_name:updated.original_name}:item));
      setRenameOpen(false);
      notify('Имя файла изменено');
    }catch(e){setError(e.message||'Не удалось переименовать файл.');}
    finally{setRenameBusy(false);}
  }

  async function action(name,item,value){
    try{
      if(name==='download'){
        const data=await api('download',{mediaId:item.id});
        // The download attribute is ignored for cross-origin object-storage URLs.
        // Fetch the original into a Blob, then download it from a same-origin blob URL.
        const response=await fetch(data.url);
        if(!response.ok)throw new Error('Не удалось получить файл для скачивания.');
        const blob=await response.blob();
        const objectUrl=URL.createObjectURL(blob);
        const a=document.createElement('a');a.href=objectUrl;a.download=data.fileName||item.original_name||'download';a.style.display='none';
        document.body.appendChild(a);a.click();a.remove();
        window.setTimeout(()=>URL.revokeObjectURL(objectUrl),60000);
        return;
      }
      await api(name,{mediaId:item.id,value});
      if(selected?.id===item.id&&name!=='favorite')setSelected(null);
      notify(name==='trash'?'Файл перемещён в корзину':name==='restore'?'Файл восстановлен':name==='delete-permanently'?'Файл удалён':name==='favorite'?(value?'Добавлено в избранное':'Удалено из избранного'):'Готово');
      await load();
    }catch(e){setError(e.message);}
  }

  const counts=useMemo(()=>{
    const map={};for(const item of items){const d=item.capture_at?new Date(item.capture_at):new Date(item.created_at);if(!Number.isNaN(d.getTime())){const k=d.getFullYear()+'-'+d.getMonth()+'-'+d.getDate();map[k]=(map[k]||0)+1;}}
    return map;
  },[items]);
  const calendar=useMemo(()=>{
    const first=new Date(year,month,1),offset=(first.getDay()+6)%7,total=new Date(year,month+1,0).getDate();
    return [...Array(offset).fill(null),...Array.from({length:total},(_,i)=>i+1)];
  },[year,month]);
  const visibleItems=useMemo(()=>items.filter(item=>{
    if(view==='trash'?!item.deleted_at:!!item.deleted_at)return false;
    if(selectedDay){const d=new Date(item.capture_at||item.created_at);if(d.getFullYear()!==year||d.getMonth()!==month||d.getDate()!==selectedDay)return false;}
    return true;
  }),[items,view,selectedDay,year,month]);
  const prioritizedThumbnailIds=useMemo(()=>new Set(visibleItems.slice(0,12).map(item=>item.id)),[visibleItems]);
  const modalItems=useMemo(()=>currentFolder&&selected&&folderItems.some(item=>item.id===selected.id)?folderItems:visibleItems,[currentFolder,folderItems,selected?.id,visibleItems]);
  const selectedIndex=selected?modalItems.findIndex(item=>item.id===selected.id):-1;
  async function moveSelected(delta){
    const inFolder=!!(currentFolder&&selected&&folderItems.some(item=>item.id===selected.id));
    if(inFolder){
      if(!modalItems.length)return;
      const next=(Math.max(0,selectedIndex)+delta+modalItems.length)%modalItems.length;
      setSelected(modalItems[next]);
      return;
    }
    const currentIndex=visibleItems.findIndex(item=>item.id===selected?.id);
    const targetIndex=currentIndex+delta;
    if(targetIndex>=0&&targetIndex<visibleItems.length){setSelected(visibleItems[targetIndex]);return;}
    const nextPage=page+(delta>0?1:-1);
    if(nextPage<0|| (delta>0&&!hasMorePages))return;
    try{
      const offset=pageOffsetsRef.current[nextPage]??(nextPage*LIBRARY_PAGE_SIZE);
      const params={view,limit:LIBRARY_PAGE_SIZE,offset};
      if(type!=='all'&&view==='all')params.type=type;
      const list=await api('',{},'GET',params);
      const nextItems=list.items||[];
      if(!nextItems.length)return;
      pageOffsetsRef.current[nextPage+1]=Number(list.nextOffset??(offset+nextItems.length));
      pageOffsetsRef.current.length=nextPage+2;
      const morePages=Boolean(list.hasMore);
      const total=Number(list.total)||0;
      setHasMorePages(morePages);
      setTotalPages(Math.max(nextPage+1,Math.ceil(total/LIBRARY_PAGE_SIZE)));
      setTotalItems(total);
      setItems(nextItems);setPage(nextPage);setSelected(delta>0?nextItems[0]:nextItems[nextItems.length-1]);
    }catch(error){setError(error.message||'Не удалось открыть следующую страницу медиатеки.');}
  }
  useEffect(()=>{
    if(!selected||renameOpen)return;
    const handlePreviewKeyDown=(event)=>{
      if(event.altKey||event.ctrlKey||event.metaKey||event.shiftKey)return;
      const target=event.target;
      if(target instanceof HTMLElement&&(target.isContentEditable||['INPUT','TEXTAREA','SELECT','BUTTON'].includes(target.tagName)))return;
      if(event.key==='ArrowLeft'){event.preventDefault();moveSelected(-1);}
      else if(event.key==='ArrowRight'){event.preventDefault();moveSelected(1);}
      else if(event.key==='Escape'){event.preventDefault();setSelected(null);}
    };
    window.addEventListener('keydown',handlePreviewKeyDown);
    return()=>window.removeEventListener('keydown',handlePreviewKeyDown);
  },[selected?.id,renameOpen,page,view,type,hasMorePages,visibleItems,modalItems,selectedIndex,currentFolder?.id]);

  const publicSelectedIndex=publicFolder?.items?.findIndex(item=>item.id===publicSelected?.id)??-1;
  function movePublicSelected(delta){
    const list=publicFolder?.items||[];
    if(!list.length)return;
    const next=(Math.max(0,publicSelectedIndex)+delta+list.length)%list.length;
    setPublicSelected(list[next]);
  }
  function handlePublicModalTouchStart(e){
    if(e.touches.length!==1)return;
    modalTouchRef.current={x:e.touches[0].clientX,y:e.touches[0].clientY};
  }
  function handlePublicModalTouchEnd(e){
    if(!modalTouchRef.current)return;
    const dx=e.changedTouches[0].clientX-modalTouchRef.current.x;
    const dy=e.changedTouches[0].clientY-modalTouchRef.current.y;
    modalTouchRef.current=null;
    if(Math.abs(dx)>55&&Math.abs(dx)>Math.abs(dy)*1.25)movePublicSelected(dx<0?1:-1);
  }
  const folderGroupedItems=useMemo(()=>{
    const sorted=[...folderItems].sort((a,b)=>(new Date(b.capture_at||b.created_at||0).getTime()||0)-(new Date(a.capture_at||a.created_at||0).getTime()||0));
    const groups=[];
    for(const item of sorted){const value=item.capture_at||item.created_at;const date=new Date(value);const key=Number.isNaN(date.getTime())?"unknown":date.getFullYear()+"-"+date.getMonth()+"-"+date.getDate();let group=groups[groups.length-1];if(!group||group.key!==key){group={key,title:key==="unknown"?"Дата неизвестна":dateLabel(value),items:[]};groups.push(group);}group.items.push(item);}
    return groups;
  },[folderItems]);
  function toggleDateSelection(groupItems){const ids=groupItems.map(item=>item.id);const allSelected=ids.length>0&&ids.every(id=>selectedIds.includes(id));setSelectedIds(current=>allSelected?current.filter(id=>!ids.includes(id)):[...new Set([...current,...ids])]);}
  const groupedItems=useMemo(()=>{
    const sorted=[...visibleItems].sort((a,b)=>{
      const da=new Date(a.capture_at||a.created_at||0).getTime()||0;
      const db=new Date(b.capture_at||b.created_at||0).getTime()||0;
      return db-da;
    });
    const groups=[];
    for(const item of sorted){
      const value=item.capture_at||item.created_at;
      const date=new Date(value);
      const key=Number.isNaN(date.getTime())?'unknown':date.getFullYear()+'-'+date.getMonth()+'-'+date.getDate();
      let group=groups[groups.length-1];
      if(!group||group.key!==key){group={key,title:key==='unknown'?'Дата неизвестна':dateLabel(value),items:[]};groups.push(group);}
      group.items.push(item);
    }
    return groups;
  },[visibleItems]);
  const changeMonth=(delta)=>{const d=new Date(year,month+delta,1);setMonth(d.getMonth());setYear(d.getFullYear());setSelectedDay(null);};
  const pageTitle=view==='trash'?'Корзина':view==='favorites'?'Избранное':type==='image'?'Фотографии':type==='video'?'Видео':'Все файлы';
  const storageCapacity=(stats?.storages||[]).reduce((sum,s)=>sum+Number(s.capacity_bytes||0),0);
  const storageRemaining=(stats?.storages||[]).reduce((sum,s)=>sum+Number(s.remaining_bytes||0),0);
  const transferPercent=uploadTransfer?.total?Math.min(100,Math.round(uploadTransfer.loaded/uploadTransfer.total*100)):uploadProgress;
  const currentFilePercent=uploadTransfer?.fileTotal?Math.min(100,Math.round((uploadTransfer.fileLoaded||0)/uploadTransfer.fileTotal*100)):0;
  

  if(shareTokenInUrl)return <main className="public-folder-page"><header className="public-folder-header"><span className="photo-brand-mark"><Aperture size={20}/></span><div><b>ORIANT PHOTOS</b><span>Публичная папка · только скачивание</span></div></header>{publicLoading?<div className="photo-empty"><LoaderCircle className="spin"/>Загружаем папку…</div>:publicError?<div className="photo-empty"><h2>Папка недоступна</h2><p>{publicError}</p></div>:publicFolder&&<><section className="public-folder-intro"><span className="eyebrow">ОБЩИЙ АЛЬБОМ</span><h1>{publicFolder.folder.name}</h1><p>{publicFolder.total} {publicFolder.total===1?'файл':publicFolder.total<5?'файла':'файлов'}</p>{publicFolder.items.length>0&&<button className="photo-primary-btn public-folder-zip" onClick={downloadPublicFolderZip} disabled={publicArchiveBusy}><FileArchive size={16}/>{publicArchiveBusy?'Подготавливаем архив…':'Скачать всю папку ZIP'}</button>}</section>{publicFolder.items.length?<div className="public-folder-grid">{publicFolder.items.map(item=><article className="public-folder-card" key={item.id}><button type="button" className="public-folder-media" onClick={()=>setPublicSelected(item)} aria-label={'Предпросмотр '+item.original_name}>{item.media_type==='video'?<video src={item.preview_url} muted playsInline preload="metadata"/>:<img src={item.preview_url} loading="lazy" alt={item.original_name}/>}</button><div><b title={item.original_name}>{item.original_name}</b><a href={item.download_url}><Download size={15}/> Скачать</a></div></article>)}</div>:<div className="photo-empty"><FolderOpen size={26}/><h3>Папка пока пуста</h3></div>}</>}{publicSelected&&<div className="modal-backdrop" onClick={()=>setPublicSelected(null)}><div className="preview-modal public-preview-modal" onClick={e=>e.stopPropagation()}><div className="modal-head"><div><b>{publicSelected.original_name}</b><span>{dateLabel(publicSelected.capture_at)} · {formatBytes(publicSelected.file_size_bytes)} · {publicSelectedIndex+1} / {publicFolder.items.length}</span></div><div className="modal-nav-actions"><button className="icon-button" onClick={()=>movePublicSelected(-1)} disabled={publicFolder.items.length<2} title="Предыдущий файл"><ChevronLeft/></button><button className="icon-button" onClick={()=>movePublicSelected(1)} disabled={publicFolder.items.length<2} title="Следующий файл"><ChevronRight/></button><button className="icon-button" onClick={()=>setPublicSelected(null)} aria-label="Закрыть"><X/></button></div></div><div className="modal-media public-modal-media" onTouchStart={handlePublicModalTouchStart} onTouchEnd={handlePublicModalTouchEnd}>{publicSelected.media_type==='video'?<video controls autoPlay playsInline src={publicSelected.preview_url}/>:<img src={publicSelected.preview_url} alt={publicSelected.original_name}/>}</div><div className="modal-actions"><a className="photo-primary-btn" href={publicSelected.download_url}><Download size={16}/> Скачать оригинал</a><a className="photo-secondary-btn" href={publicSelected.open_url} target="_blank" rel="noopener noreferrer"><ExternalLink size={16}/> Открыть оригинал отдельно</a></div></div></div>}{publicError&&publicFolder&&<div className="photo-alert public-folder-error">{publicError}</div>}</main>;
  if(authLoading)return <div className="loading-screen"><Aperture/><span>Загружаем Oriant Photos…</span></div>;
  if(!session)return <div className="auth-page"><div className="auth-card"><a className="brand" href="/"><span className="brand-mark"><Aperture/></span><span>ORIANT <b>PHOTOS</b></span></a><div className="auth-hero"><span className="eyebrow"><span className="live-dot"/> ЛИЧНЫЙ ФОТОАРХИВ</span><h1>Ваши моменты.<br/><em>Всегда рядом.</em></h1><p>Фотографии и видео в одном месте, аккуратно разложенные по датам съёмки.</p></div><form className="login-form" onSubmit={signIn}><label htmlFor="password">Пароль доступа</label><input id="password" type="password" autoComplete="current-password" required placeholder="Введите пароль" value={password} onChange={e=>setPassword(e.target.value)}/><button className="primary-button" type="submit">Войти <ArrowUpRight size={17}/></button>{authError&&<div className="inline-error"><AlertCircle size={15}/>{authError}</div>}<small>Закрытый личный фотоархив. Доступ только по паролю.</small></form><div className="auth-foot"><button className="theme-button" onClick={()=>setTheme(theme==='light'?'dark':'light')}>{theme==='light'?<Moon size={16}/>:<Sun size={16}/>} {theme==='light'?'Тёмная тема':'Светлая тема'}</button><span>Ваш архив остаётся личным</span></div></div></div>

  return <main className="photo-shell">
    <header className="photo-topbar">
      <a className="photo-brand" href="#"><span className="photo-brand-mark"><Aperture size={20}/></span><span>ORIANT <b>PHOTOS</b></span></a>
      <div className="photo-top-actions"><button className="photo-icon-btn" onClick={()=>setTheme(theme==='light'?'dark':'light')} title="Сменить тему">{theme==='light'?<Moon size={17}/>:<Sun size={17}/>}</button><button className="photo-icon-btn" onClick={signOut} title="Выйти"><LogOut size={17}/></button></div>
    </header>
    <nav className="photo-section-nav" role="tablist" aria-label="Разделы Oriant Photos">
      <button role="tab" aria-selected={activeTab==='library'} className={activeTab==='library'?'photo-section-tab selected':'photo-section-tab'} onClick={()=>setActiveTab('library')}><Images size={17}/>Медиатека<span>{stats?.totals?.total_files||0}</span></button>
      <button role="tab" aria-selected={activeTab==='files'} className={activeTab==='files'?'photo-section-tab selected':'photo-section-tab'} onClick={()=>setActiveTab('files')}><FileIcon size={17}/>Файлы<span>{driveFolders.length+driveItems.length}</span></button>
      <button role="tab" aria-selected={activeTab==='folders'} className={activeTab==='folders'?'photo-section-tab selected':'photo-section-tab'} onClick={()=>{setActiveTab('folders');setCurrentFolder(null);setSelectedIds([]);}}><Folder size={17}/>Папки<span>{folders.length}</span></button>
      <button role="tab" aria-selected={activeTab==='upload'} className={activeTab==='upload'?'photo-section-tab selected':'photo-section-tab'} onClick={()=>setActiveTab('upload')}><CloudUpload size={17}/>Загрузить{uploading&&<i className="photo-tab-live"/>}</button>
    </nav>
    {error&&<div className="photo-alert"><AlertCircle size={16}/><span>{error}</span><button onClick={()=>setError('')}><X size={15}/></button></div>}
    {notice&&<div className="photo-notice"><Check size={16}/>{notice}</div>}
    <div className="photo-storage-summary"><div className="photo-storage-main"><div className="photo-storage-icon"><HardDrive size={19}/></div><div><span>ЗАНЯТО В ХРАНИЛИЩЕ</span><strong>{formatBytes(stats?.totals?.total_bytes||0)} <small>из {formatBytes(storageCapacity)}</small></strong><small>в том числе файлы: {formatBytes(stats?.totals?.drive_bytes||0)}</small>{Number(stats?.totals?.preview_bytes||0)>0&&<small className="photo-storage-preview-note">в том числе предпросмотры: {formatBytes(stats.totals.preview_bytes)}</small>}<span className="photo-storage-available-label">ОСТАЛОСЬ СВОБОДНО</span><b className="photo-storage-available">{formatBytes(storageRemaining)}</b></div></div><div className="photo-storage-breakdown">{(stats?.storages||[]).map(s=><div className="photo-bucket" key={s.name}><div><span>{s.name}</span><b>{formatBytes(s.used_bytes)} / {formatBytes(s.capacity_bytes)} · свободно {formatBytes(s.remaining_bytes)}</b></div><div className="photo-bucket-track"><i style={{width:(Number(s.capacity_bytes)>0?Math.min(100,Number(s.used_bytes)/Number(s.capacity_bytes)*100):0)+'%'}}/></div></div>)}</div></div>
    {activeTab==='library'&&<section className="photo-panel tab-panel">
      <div className="photo-panel-heading"><div>{view!=='all'&&<h2>{view==='trash'?'Корзина':'Избранное'}</h2>}</div><button className="photo-refresh" onClick={refresh} title="Обновить"><RefreshCw size={16}/></button></div>


      <div className="photo-library-toolbar"><div className="photo-filter-tabs"><button className={view==='all'?'active':''} onClick={()=>{setView('all');setType('all');setPage(0);setSelectedDay(null)}}>Все файлы</button><button className={view==='favorites'?'active':''} onClick={()=>{setView('favorites');setType('all');setPage(0);setSelectedDay(null)}}><Heart size={14}/> Избранное</button><button className={view==='trash'?'active':''} onClick={()=>{setView('trash');setType('all');setPage(0);setSelectedDay(null)}}><Trash2 size={14}/> Корзина</button></div><div className="photo-type-filter"><button className={type==='all'?'active':''} onClick={()=>{setType('all');setPage(0)}}>Все</button><button className={type==='image'?'active':''} onClick={()=>{setType('image');setPage(0)}}>Фото</button><button className={type==='video'?'active':''} onClick={()=>{setType('video');setPage(0)}}>Видео</button></div></div>
      {!loading&&totalPages>1&&<div className="photo-pagination"><button className="photo-secondary-btn photo-page-arrow" onClick={()=>setPage(p=>Math.max(0,p-1))} disabled={page===0} aria-label="Предыдущая страница" title="Предыдущая страница"><ChevronLeft size={19}/></button><span>Страница <b>{page+1}</b> из <b>{totalPages}</b></span><button className="photo-secondary-btn photo-page-arrow" onClick={()=>setPage(p=>p+1)} disabled={page>=totalPages-1||!hasMorePages} aria-label="Следующая страница" title="Следующая страница"><ChevronRight size={19}/></button></div>}
      {loading?<div className="photo-empty"><LoaderCircle className="spin" size={25}/><p>Загружаем медиатеку…</p></div>:visibleItems.length===0?<div className="photo-empty"><div className="photo-empty-icon"><ImagePlus size={25}/></div><h3>{view==='trash'?'Корзина пуста':'Здесь пока нет файлов'}</h3><p>{view==='trash'?'Удалённые файлы появятся здесь.':'Перейди во вкладку «Загрузить», чтобы добавить фотографии, видео или ZIP-архив.'}</p><button className="photo-primary-btn" onClick={()=>setActiveTab('upload')}><CloudUpload size={16}/> Перейти к загрузке</button></div>:<div className="photo-date-groups">{groupedItems.map(group=><section className="photo-date-group" key={group.key}><div className="photo-date-heading"><h3>{group.title}</h3><button type="button" className="date-select-toggle" onClick={()=>toggleDateSelection(group.items)} aria-label="Выбрать все файлы этой даты" title="Выбрать все файлы этой даты"><CheckSquare size={16}/></button><span>{group.items.length} {group.items.length===1?'файл':group.items.length<5?'файла':'файлов'}</span></div><div className="photo-media-grid">{group.items.map(item=><article className={'photo-media-card '+(selectedIds.includes(item.id)?'is-selected':'')} key={item.id}><button className="photo-media-preview" onPointerDown={()=>{longPressTriggeredRef.current=false;clearTimeout(longPressTimerRef.current);longPressTimerRef.current=setTimeout(()=>{longPressTriggeredRef.current=true;suppressOpenRef.current=true;toggleSelected(item.id);},480);}} onPointerUp={()=>clearTimeout(longPressTimerRef.current)} onPointerLeave={()=>clearTimeout(longPressTimerRef.current)} onPointerCancel={()=>clearTimeout(longPressTimerRef.current)} onClick={()=>{if(longPressTriggeredRef.current){longPressTriggeredRef.current=false;return;}if(selectedIds.length){toggleSelected(item.id);return;}setSelected(item);}}>{item.thumbnail_url?<img src={item.thumbnail_url} loading={prioritizedThumbnailIds.has(item.id)?'eager':'lazy'} decoding="async" fetchPriority={prioritizedThumbnailIds.has(item.id)?'high':'auto'} alt={item.original_name}/>:<div className="photo-thumb-fallback">{item.media_type==='video'?<Video/>:<Images/>}</div>}{item.media_type==='video'&&<span className="photo-video-chip"><Film size={12}/>{item.duration_seconds?Math.floor(item.duration_seconds/60)+':'+String(Math.floor(item.duration_seconds%60)).padStart(2,'0'):'Видео'}</span>}</button><div className="photo-media-info"><div><b title={item.original_name}>{item.original_name}</b><span>{formatBytes(item.file_size_bytes)}</span></div>{view==='trash'&&<button className={'photo-favorite '+(selectedIds.includes(item.id)?'favorited':'')} onClick={()=>toggleSelected(item.id)} title={selectedIds.includes(item.id)?'Снять выделение':'Выбрать файл'}><CheckSquare size={16}/></button>}<button className={'photo-favorite '+(item.is_favorite?'favorited':'')} onClick={()=>action('favorite',item,!item.is_favorite)} title="Избранное"><Heart size={16} fill={item.is_favorite?'currentColor':'none'}/></button></div>{view==='trash'&&<div className="photo-trash-actions"><button onClick={()=>action('restore',item)}><RotateCcw size={13}/>Восстановить</button><button onClick={()=>action('delete-permanently',item)}><Trash2 size={13}/>Удалить навсегда</button></div>}</article>)}</div></section>)}</div>}
      {!loading&&totalPages>1&&<div className="photo-pagination"><button className="photo-secondary-btn photo-page-arrow" onClick={()=>setPage(p=>Math.max(0,p-1))} disabled={page===0} aria-label="Предыдущая страница" title="Предыдущая страница"><ChevronLeft size={19}/></button><span>Страница <b>{page+1}</b> из <b>{totalPages}</b></span><button className="photo-secondary-btn photo-page-arrow" onClick={()=>setPage(p=>p+1)} disabled={page>=totalPages-1||!hasMorePages} aria-label="Следующая страница" title="Следующая страница"><ChevronRight size={19}/></button></div>}
    </section>}
    {activeTab==='folders'&&<section className="photo-panel tab-panel">
      <div className="photo-panel-heading"><div><h2>{currentFolder?currentFolder.name:'Мои папки'}</h2><p>{currentFolder?'Файлы в этой папке':'Создавай альбомы и собирай в них выбранные фото и видео.'}</p></div><div className="folder-heading-actions">{currentFolder&&<button className="photo-secondary-btn" onClick={()=>{setCurrentFolder(null);setFolderItems([]);setFolderShareLink('');}}><ChevronLeft size={16}/> Все папки</button>}<button className="photo-primary-btn" onClick={()=>setFolderDialog(true)}><FolderPlus size={16}/> Создать папку</button></div></div>
      {currentFolder?<>{uploading&&<div className="photo-transfer-card folder-transfer-card"><div className="photo-transfer-head"><div className="photo-transfer-icon"><LoaderCircle className="spin" size={22}/></div><div><span>ИДЁТ ЗАГРУЗКА</span><h3>{uploadText||'Передача файлов на сервер'}</h3></div><strong>{transferPercent}%</strong></div><div className="photo-transfer-track"><i style={{width:transferPercent+'%'}}/></div><div className="photo-transfer-stats photo-transfer-group-stats"><div><span>Вся группа файлов</span><b>{formatBytes(uploadTransfer?.total||0)}</b></div><div><span>Уже загружено</span><b>{formatBytes(uploadTransfer?.loaded||0)}</b></div><div><span>Осталось загрузить</span><b>{formatBytes(Math.max(0,(uploadTransfer?.total||0)-(uploadTransfer?.loaded||0)))}</b></div></div><div className="photo-file-progress-list"><div className="photo-file-progress-title"><b>Файлы загрузки</b><span>{uploadFileProgress.filter(item=>item.status==='Загружается').length}</span></div><div className="photo-file-progress-grid">{uploadFileProgress.filter(item=>item.status==='Загружается').map(item=><div className="photo-file-progress-tile" key={item.id}><div className="photo-file-progress-tile-top"><span title={item.name}>{item.name}</span><small>{item.status}</small></div><div className="photo-file-progress-tile-bottom"><b>{formatBytes(item.loaded)} <i>из</i> {formatBytes(item.size)}</b><strong>{item.size?Math.round(item.loaded/item.size*100):0}%</strong></div></div>)}</div></div><div className="photo-transfer-speed photo-transfer-speed-bottom"><span><span className="photo-status-dot"/> Текущая скорость</span><b>{formatBytes(uploadSpeed)}/с</b></div><div className="photo-transfer-foot"><span className="photo-status-dot"/> Не закрывай страницу, пока идёт обработка.</div></div>}<div className="folder-toolbar"><span>{folderItems.length} файлов · файлы остаются в общей медиатеке</span><div className="folder-toolbar-actions">{currentFolder.share_token?<button className="photo-secondary-btn" onClick={()=>shareFolder(currentFolder)}><Link2 size={15}/> Ссылка доступна</button>:<button className="photo-secondary-btn" onClick={()=>shareFolder(currentFolder)}><Link2 size={15}/> Создать публичную ссылку</button>}<button className="photo-secondary-btn danger" onClick={()=>deleteFolder(currentFolder)}><Trash2 size={15}/> Удалить папку</button></div></div>{folderShareLink&&<div className="folder-share-box"><Link2 size={16}/><input readOnly value={folderShareLink}/><button onClick={()=>{navigator.clipboard?.writeText(folderShareLink);notify('Ссылка скопирована');}}><Copy size={15}/> Копировать</button><button onClick={()=>window.open(folderShareLink,'_blank','noopener')}><ExternalLink size={15}/></button><button className="danger" onClick={()=>disableFolderShare(currentFolder)}>Отключить</button></div>}{folderItems.length?<div className="photo-date-groups folder-date-groups">{folderGroupedItems.map(group=><section className="photo-date-group" key={group.key}><div className="photo-date-heading"><h3>{group.title}</h3><span>{group.items.length} файлов</span><button type="button" className="date-select-toggle" onClick={()=>toggleDateSelection(group.items)} aria-label="Выбрать все файлы этой даты" title="Выбрать все файлы этой даты"><CheckSquare size={16}/></button></div><div className="photo-media-grid folder-media-grid">{group.items.map(item=><article className={"photo-media-card "+(selectedIds.includes(item.id)?"is-selected":"")} key={item.id}><button className="photo-media-preview" onPointerDown={()=>{longPressTriggeredRef.current=false;clearTimeout(longPressTimerRef.current);longPressTimerRef.current=setTimeout(()=>{longPressTriggeredRef.current=true;suppressOpenRef.current=true;toggleSelected(item.id);},480);}} onPointerUp={()=>clearTimeout(longPressTimerRef.current)} onPointerLeave={()=>clearTimeout(longPressTimerRef.current)} onPointerCancel={()=>clearTimeout(longPressTimerRef.current)} onClick={()=>{if(longPressTriggeredRef.current){longPressTriggeredRef.current=false;return;}if(selectedIds.length){toggleSelected(item.id);return;}setSelected(item);}}>{item.thumbnail_url?<img src={item.thumbnail_url} loading="lazy" alt={item.original_name}/>:<div className="photo-thumb-fallback">{item.media_type==="video"?<Video/>:<Images/>}</div>}{item.media_type==="video"&&<span className="photo-video-chip"><Film size={12}/>Видео</span>}</button><div className="photo-media-info"><div><b title={item.original_name}>{item.original_name}</b><span>{formatBytes(item.file_size_bytes)}</span></div><button className="photo-favorite" title="Убрать из папки" onClick={()=>removeFromFolder(item.id)}><X size={16}/></button></div></article>)}</div></section>)}</div>:<div className="photo-empty"><FolderOpen size={26}/><h3>Папка пуста</h3><p>Выбери файлы в медиатеке и нажми «Добавить в папку».</p><button className="photo-primary-btn" onClick={()=>setActiveTab('library')}>Открыть медиатеку</button></div>}</>:folders.length?<div className="folder-grid">{folders.map(folder=><article className="folder-card" key={folder.id}><button className="folder-card-open" onClick={()=>openFolder(folder)}><div className="folder-card-icon"><Folder size={25}/></div><b>{folder.name}</b><span>{folder.file_count} файлов</span></button><div className="folder-card-actions"><span>{folder.file_count} файлов</span><button title="Удалить папку" onClick={()=>deleteFolder(folder)}><Trash2 size={16}/></button></div></article>)}</div>:<div className="photo-empty"><div className="photo-empty-icon"><FolderPlus size={25}/></div><h3>Папок пока нет</h3><p>Создай первую папку, а затем добавляй в неё выбранные фотографии и видео.</p><button className="photo-primary-btn" onClick={()=>setFolderDialog(true)}><FolderPlus size={16}/> Создать папку</button></div>}
    </section>}
    {folderDialog&&<div className="modal-backdrop" onClick={()=>setFolderDialog(false)}><div className="folder-dialog" onClick={e=>e.stopPropagation()}><div className="modal-head"><b>Новая папка</b><button className="icon-button" onClick={()=>setFolderDialog(false)}><X/></button></div><label>Название папки</label><input autoFocus maxLength={80} placeholder="Например, Отпуск 2026" value={folderName} onChange={e=>setFolderName(e.target.value)} onKeyDown={e=>{if(e.key==='Enter')createFolder();}}/><div><button className="photo-secondary-btn" onClick={()=>setFolderDialog(false)}>Отмена</button><button className="photo-primary-btn" disabled={!folderName.trim()} onClick={createFolder}>Создать</button></div></div></div>}
    {folderPicker&&<div className="modal-backdrop" onClick={()=>setFolderPicker(false)}><div className="folder-dialog" onClick={e=>e.stopPropagation()}><div className="modal-head"><b>Добавить в папку</b><button className="icon-button" onClick={()=>setFolderPicker(false)}><X/></button></div><p>Выбрано файлов: {selectedIds.length}</p><div className="folder-picker-list">{folders.map(folder=><button key={folder.id} onClick={()=>addSelectedToFolder(folder.id)}><Folder size={18}/><span>{folder.name}</span><small>{folder.file_count} файлов</small></button>)}</div><button className="photo-secondary-btn" onClick={()=>{setFolderPicker(false);setAddSelectionAfterCreate(true);setFolderDialog(true);}}> <FolderPlus size={15}/> Создать новую папку</button></div></div>}
    {activeTab==='files'&&<section className="photo-panel tab-panel drive-panel">
      <div className="photo-panel-heading"><div><h2>{driveFolder?driveFolder.name:'Файлы'}</h2><p>{driveFolder?'Содержимое папки · можно создавать вложенные папки':'Отдельное хранилище документов, архивов, аудио и любых других файлов.'}</p></div>
        <div className="drive-heading-actions">{driveFolder&&<button className="photo-secondary-btn" onClick={()=>loadDriveFolder(driveFolder.parent_id||null)}><ChevronLeft size={16}/> Назад</button>}
          <button className="photo-secondary-btn" onClick={()=>setDriveFolderDialog(true)}><FolderPlus size={15}/> Папка</button>
          <button className="photo-primary-btn" onClick={()=>driveInputRef.current?.click()} disabled={driveUploading}><Upload size={15}/> Загрузить</button></div></div>
      {driveUploading&&<div className="photo-transfer-card drive-transfer-card"><div className="photo-transfer-head"><div className="photo-transfer-icon"><LoaderCircle className="spin" size={22}/></div><div><span>ИДЁТ ЗАГРУЗКА</span><h3>{driveUploadProgress.current||'Передача файлов на сервер'}</h3></div><strong>{driveUploadProgress.totalBytes?Math.min(100,Math.round((driveUploadProgress.transferred||0)/driveUploadProgress.totalBytes*100)):0}%</strong></div><div className="photo-transfer-track"><i style={{width:(driveUploadProgress.totalBytes?Math.min(100,(driveUploadProgress.transferred||0)/driveUploadProgress.totalBytes*100):0)+'%'}}/></div><div className="photo-transfer-stats photo-transfer-group-stats"><div><span>Вся группа файлов</span><b>{formatBytes(driveUploadProgress.totalBytes||0)}</b></div><div><span>Уже передано</span><b>{formatBytes(driveUploadProgress.transferred||0)}</b></div><div><span>Осталось</span><b>{formatBytes(Math.max(0,(driveUploadProgress.totalBytes||0)-(driveUploadProgress.transferred||0)))}</b></div></div><div className="photo-file-progress-list"><div className="photo-file-progress-title"><b>Файлы загрузки</b><span>{driveFileProgress.filter(item=>item.status==='Загружается').length}</span></div><div className="photo-file-progress-grid">{driveFileProgress.filter(item=>item.status!=='Завершён').map(item=>{const percent=item.size?Math.min(100,Math.round(item.loaded/item.size*100)):0;return <div className="photo-file-progress-tile" key={item.id}><div className="photo-file-progress-tile-top"><span title={item.name}>{item.name}</span><small>{item.status}</small></div><div className="photo-file-progress-tile-bottom"><b>{formatBytes(item.loaded)} <i>из</i> {formatBytes(item.size)}</b><strong>{percent}%</strong></div></div>})}</div></div><div className="photo-transfer-speed photo-transfer-speed-bottom"><span><span className="photo-status-dot"/> Текущая скорость</span><b>{formatBytes(driveUploadSpeed)}/с</b></div><div className="photo-transfer-foot"><span className="photo-status-dot"/> Не закрывай страницу, пока идёт обработка.</div></div>}
      {driveFolders.length>0&&<div className="drive-folder-grid">{driveFolders.map(folder=><div className="drive-folder-card" key={folder.id}><button className="drive-folder-open" onClick={()=>loadDriveFolder(folder.id)}><Folder size={22}/><span><b>{folder.name}</b><small>Открыть папку</small></span><ChevronRight size={16}/></button><button className="drive-row-more danger" title="Удалить папку" onClick={()=>deleteDriveFolder(folder)}><Trash2 size={16}/></button></div>)}</div>}
      {driveItems.length>0&&<div className="drive-file-list">{driveItems.map(item=><div className="drive-file-row" key={item.id}>
        <div className="drive-file-icon">{item.mime_type?.startsWith('image/')?<FileImage size={19}/>:item.mime_type?.startsWith('video/')?<FileVideo size={19}/>:item.mime_type?.startsWith('audio/')?<Music size={19}/>:/zip|compressed|archive/i.test(item.mime_type||'')?<Archive size={19}/>:item.mime_type?.includes('text')||item.mime_type?.includes('pdf')?<FileText size={19}/>:item.mime_type?.includes('json')||item.mime_type?.includes('javascript')?<FileCode size={19}/>:<FileIcon size={19}/>}</div>
        <div className="drive-file-details"><b title={item.original_name}>{item.original_name}</b><small>{item.mime_type||'Неизвестный формат'} · {formatBytes(item.file_size_bytes)}</small></div>
        <button className="drive-file-download" onClick={()=>downloadDriveFile(item)} title="Скачать файл"><Download size={17}/></button><button className="drive-row-more" title="Создать публичную ссылку и скопировать" disabled={driveBusy} onClick={()=>shareDriveFile(item)}><Link2 size={16}/></button><button className="drive-row-more" title="Переименовать и переместить" onClick={()=>{setDriveActionItem(item);setDriveRenameValue(item.original_name||"");}}><Pencil size={16}/></button><button className="drive-row-more danger" title="Удалить файл" onClick={()=>deleteDriveFile(item)}><Trash2 size={16}/></button></div>)}</div>}
      {!driveFolders.length&&!driveItems.length&&!driveUploading&&<div className="photo-empty"><div className="photo-empty-icon"><FolderOpen size={25}/></div><h3>{driveFolder?'Папка пока пуста':'Здесь пока нет файлов'}</h3><p>{driveFolder?'Создай подпапку или загрузи файлы прямо сюда.':'Создай первую папку или загрузи файлы в корень раздела.'}</p><button className="photo-primary-btn" onClick={()=>driveInputRef.current?.click()}><Upload size={16}/> Загрузить файлы</button></div>}
      <div className="drive-storage-footer"><span><HardDrive size={15}/> Объём файлов в этом разделе: <b>{formatBytes(stats?.totals?.drive_bytes||0)}</b></span><span>Свободно в хранилище: <b>{formatBytes(storageRemaining)}</b></span></div>
    </section>}
    {driveActionItem&&<div className="modal-backdrop" onClick={()=>setDriveActionItem(null)}><div className="folder-dialog" onClick={e=>e.stopPropagation()}><div className="modal-head"><b>Действия с файлом</b><button className="icon-button" onClick={()=>setDriveActionItem(null)}><X/></button></div><label>Новое имя файла</label><input autoFocus maxLength={240} value={driveRenameValue} onChange={e=>setDriveRenameValue(e.target.value)}/><div><button className="photo-secondary-btn" disabled={driveBusy} onClick={()=>{setDriveActionItem(null);setDriveMoveOpen(true);}}>Переместить</button><button className="photo-primary-btn" disabled={driveBusy||!driveRenameValue.trim()||driveRenameValue.trim()===driveActionItem.original_name} onClick={renameDriveFile}>Переименовать</button></div><button className="photo-secondary-btn" disabled={driveBusy} onClick={()=>shareDriveFile(driveActionItem)}><Link2 size={15}/> Создать публичную ссылку</button><button className="photo-secondary-btn" disabled={driveBusy} onClick={()=>unshareDriveFile(driveActionItem)}><X size={15}/> Отключить ссылку</button><button className="photo-secondary-btn" onClick={()=>downloadDriveFile(driveActionItem)}><Download size={15}/> Скачать</button><button className="photo-secondary-btn" disabled={driveBusy} onClick={moveDriveFileToLibrary}><Images size={15}/> Переместить в медиатеку</button><button className="photo-secondary-btn" onClick={()=>deleteDriveFile(driveActionItem)}><Trash2 size={15}/> Удалить в корзину</button></div></div>}{driveMoveOpen&&<div className="modal-backdrop" onClick={()=>setDriveMoveOpen(false)}><div className="folder-dialog" onClick={e=>e.stopPropagation()}><div className="modal-head"><b>Переместить файл</b><button className="icon-button" onClick={()=>setDriveMoveOpen(false)}><X/></button></div><button className="photo-secondary-btn" disabled={driveBusy} onClick={()=>moveDriveFile(null)}>Файлы · корень</button>{driveFolders.map(folder=><button className="photo-secondary-btn" key={folder.id} disabled={driveBusy} onClick={()=>moveDriveFile(folder.id)}><Folder size={15}/>{folder.name}</button>)}</div></div>}{driveFolderDialog&&<div className="modal-backdrop" onClick={()=>setDriveFolderDialog(false)}><div className="folder-dialog" onClick={e=>e.stopPropagation()}><div className="modal-head"><b>Новая папка</b><button className="icon-button" onClick={()=>setDriveFolderDialog(false)}><X/></button></div><label>Название папки</label><input autoFocus maxLength={80} placeholder="Например, Документы" value={driveFolderName} onChange={e=>setDriveFolderName(e.target.value)} onKeyDown={e=>{if(e.key==='Enter')createDriveFolder();}}/><div><button className="photo-secondary-btn" onClick={()=>setDriveFolderDialog(false)}>Отмена</button><button className="photo-primary-btn" disabled={!driveFolderName.trim()} onClick={createDriveFolder}>Создать</button></div></div></div>}
    {activeTab==='upload'&&<section className="photo-panel photo-upload-panel tab-panel">
      <div className="photo-panel-heading"><div><h2>Загрузить в архив</h2><p>Выбери отдельные фото и видео или целый ZIP-архив.</p></div><div className="photo-panel-heading-icon"><CloudUpload size={21}/></div></div>
      {!uploading?<div className="photo-dropzone" onDragOver={e=>{e.preventDefault();e.currentTarget.classList.add('dragging')}} onDragLeave={e=>e.currentTarget.classList.remove('dragging')} onDrop={e=>{e.preventDefault();e.currentTarget.classList.remove('dragging');uploadFiles(e.dataTransfer.files)}}><div className="photo-drop-icon"><FolderOpen size={27}/></div><h3>Перетащи файлы сюда</h3><p>Можно выбрать до 500 фотографий и видео за один раз или один ZIP-архив. Архив автоматически распакуется на сервере.</p><div className="photo-picker-actions"><button className="photo-primary-btn" onClick={()=>inputRef.current?.click()}><Images size={16}/> Выбрать фото и видео</button><button className="photo-secondary-btn" onClick={()=>zipInputRef.current?.click()}><FileArchive size={16}/> Выбрать ZIP-архив</button></div><span className="photo-upload-hint">До 500 фото и видео за раз · ZIP-архивы до 25 ГБ · размер отдельных фото и видео не ограничен интерфейсом</span></div>:<div className="photo-transfer-card"><div className="photo-transfer-head"><div className="photo-transfer-icon"><LoaderCircle className="spin" size={22}/></div><div><span>ИДЁТ ЗАГРУЗКА</span><h3>{uploadText||'Передача файлов на сервер'}</h3></div><strong>{transferPercent}%</strong></div><div className="photo-transfer-track"><i style={{width:transferPercent+'%'}}/></div><div className="photo-transfer-stats photo-transfer-group-stats"><div><span>Вся группа файлов</span><b>{formatBytes(uploadTransfer?.total||0)}</b></div><div><span>Уже загружено</span><b>{formatBytes(uploadTransfer?.loaded||0)}</b></div><div><span>Осталось загрузить</span><b>{formatBytes(Math.max(0,(uploadTransfer?.total||0)-(uploadTransfer?.loaded||0)))}</b></div></div><div className="photo-file-progress-list"><div className="photo-file-progress-title"><b>Файлы загрузки</b><span>{uploadFileProgress.filter(item=>item.status==='Загружается').length}</span></div><div className="photo-file-progress-grid">{uploadFileProgress.filter(item=>item.status==='Загружается').map(item=>{const duplicate=item.status==='Дубликат';const percent=duplicate?100:(item.size?Math.min(100,Math.round(item.loaded/item.size*100)):0);return <div className="photo-file-progress-tile" key={item.id}><div className="photo-file-progress-tile-top"><span title={item.name}>{item.name}</span><small>{duplicate?'Дубликат':'Загружается'}</small></div><div className="photo-file-progress-tile-bottom"><b>{formatBytes(duplicate?item.size:item.loaded)} <i>из</i> {formatBytes(item.size)}</b><strong>{percent}%</strong></div></div>})}</div></div><div className="photo-transfer-speed photo-transfer-speed-bottom"><span><span className="photo-status-dot"/> Текущая скорость</span><b>{formatBytes(uploadSpeed)}/с</b></div><div className="photo-transfer-foot"><span className="photo-status-dot"/> Не закрывай страницу, пока идёт обработка.</div></div>}
      {!uploading&&uploadSummary&&<div className="photo-upload-result"><div className="photo-result-icon"><Check size={21}/></div><div><h3>Последняя загрузка завершена</h3><p>Добавлено: {uploadSummary.done} · дубликаты: {uploadSummary.skipped} · ошибки: {uploadSummary.failed}{uploadSummary.ignored?' · пропущено: '+uploadSummary.ignored:''}</p></div></div>}
      <div className="photo-upload-bottom"><span><HardDrive size={15}/> Свободно: <b>{formatBytes(storageRemaining)}</b></span><span>Файлы хранятся приватно</span></div>
    </section>}
    {((activeTab==='library')||(activeTab==='folders'&&currentFolder))&&selectedIds.length>0&&<aside className="photo-selection-dock" aria-label="Действия с выбранными файлами">
      <div className="photo-dock-head"><div><strong>{selectedIds.length}</strong><span> выбрано</span></div><button onClick={()=>setSelectedIds([])} aria-label="Снять выделение" title="Снять выделение"><X size={17}/></button></div>
      {activeTab==='library'&&view==='trash'?<button className="photo-dock-action danger" onClick={()=>bulkAction('delete-permanently')} disabled={bulkBusy}><Trash2 size={17}/>{bulkBusy?'Удаляем…':'Удалить навсегда ('+selectedIds.length+')'}</button>:<>
      <button className="photo-dock-action" onClick={()=>bulkAction('download')} disabled={bulkBusy}><Download size={17}/>{bulkBusy?'Подготовка…':'Скачать ZIP-архив'}</button>
      {archiveProgress&&<div className="photo-archive-progress"><div><span>{archiveProgress.current}</span><b>{archiveProgress.total?Math.round(archiveProgress.loaded/archiveProgress.total*100):0}%</b></div><div className="photo-transfer-track"><i style={{width:(archiveProgress.total?Math.min(100,archiveProgress.loaded/archiveProgress.total*100):0)+'%'}}/></div><small>{formatBytes(archiveProgress.loaded)} / {formatBytes(archiveProgress.total)} подготовлено</small></div>}
      <button className="photo-dock-action" onClick={()=>bulkAction('favorite')} disabled={bulkBusy}><Heart size={17}/>В избранное</button>
      <button className="photo-dock-action" onClick={async()=>{await loadFolders();setFolderPicker(true);}} disabled={bulkBusy}><FolderPlus size={17}/>Добавить в папку</button>
      <div className="photo-dock-date"><label htmlFor="bulk-capture-date">Переместить на дату</label><input id="bulk-capture-date" type="date" value={selectedDate} onChange={e=>setSelectedDate(e.target.value)}/><button onClick={()=>bulkAction('move-date')} disabled={bulkBusy||!selectedDate}><CalendarDays size={16}/>Применить дату</button></div>
      <button className="photo-dock-action danger" onClick={()=>bulkAction('trash')} disabled={bulkBusy}><Trash2 size={17}/>Удалить в корзину</button>
      {activeTab==='folders'&&currentFolder&&<><button className="photo-dock-action" onClick={()=>bulkAction('remove-from-folder')} disabled={bulkBusy}><X size={17}/>Убрать из папки</button><button className="photo-dock-action" onClick={()=>inputRef.current?.click()} disabled={uploading}><Upload size={17}/>Загрузить фото и видео</button></>}
      </>}
    </aside>}
    <footer className="photo-footer"><span>ORIANT PHOTOS</span></footer>
    <input ref={driveInputRef} type="file" multiple hidden onChange={e=>{uploadDriveFiles(e.target.files);e.target.value='';}}/>
    <input ref={inputRef} type="file" multiple accept="image/*,video/*" hidden onChange={e=>{uploadFiles(e.target.files,currentFolder?.id||null);e.target.value='';}}/>
    <input ref={zipInputRef} type="file" accept=".zip,application/zip,application/x-zip-compressed" hidden onChange={e=>{uploadFiles(e.target.files);e.target.value='';}}/>
    {selected&&<div className="modal-backdrop" onClick={()=>setSelected(null)}><div className="preview-modal" onClick={e=>e.stopPropagation()}><div className="modal-head"><div><b>{selected.original_name}</b><span>{dateLabel(selected.capture_at||selected.created_at)} · {formatBytes(selected.file_size_bytes)} · {selectedIndex+1} / {modalItems.length}</span></div><div className="modal-nav-actions"><button className="icon-button" onClick={()=>moveSelected(-1)} disabled={modalItems.length<2&&!( !currentFolder&&totalItems>1)} title="Предыдущее фото"><ChevronLeft/></button><button className="icon-button" onClick={()=>moveSelected(1)} disabled={modalItems.length<2&&!( !currentFolder&&totalItems>1)} title="Следующее фото"><ChevronRight/></button><button className="icon-button" onClick={()=>setSelected(null)}><X/></button></div></div><div className="modal-media" onTouchStart={handleModalTouchStart} onTouchEnd={handleModalTouchEnd}>{selected.media_type==='video'?(previewUrl?<video controls autoPlay playsInline src={previewUrl}/>:<div className="photo-empty"><LoaderCircle className="spin" size={25}/><p>Готовим совместимый предпросмотр видео в 1080p…</p></div>):<img src={previewUrl||selected.thumbnail_url||''} alt={selected.original_name}/>}</div><div className="modal-actions"><button className="secondary-button" onClick={()=>startRename(selected)}><Pencil size={16}/> Переименовать</button><button className="secondary-button" onClick={()=>action('download',selected)}><Download size={16}/> Скачать оригинал</button><button className="secondary-button" onClick={()=>{const isVideo=selected.media_type==="video";const tab=window.open("about:blank","_blank");if(!tab){setError("Разреши всплывающие окна для открытия файла в новой вкладке.");return;}tab.document.title=isVideo?"Открываем видео 1080p…":"Открываем оригинал фото…";tab.document.body.innerHTML='<p style="font:16px sans-serif;padding:24px">Подключаемся напрямую к хранилищу…</p>';api(isVideo?"preview":"download",{mediaId:selected.id}).then(data=>{if(!data.url)throw new Error(isVideo?(data.processing?"Предпросмотр 1080p ещё обрабатывается.":"Не удалось получить ссылку на видео."):"Не удалось получить ссылку на оригинал фото.");tab.location.replace(data.url);}).catch(e=>{tab.close();setError(e.message||(isVideo?"Не удалось открыть видео.":"Не удалось открыть оригинал фото."));});}}><ExternalLink size={16}/> Открыть отдельно</button><button className="secondary-button" onClick={()=>action('favorite',selected,!selected.is_favorite)}><Heart size={16}/> {selected.is_favorite?'Убрать из избранного':'В избранное'}</button><button className="danger-button" onClick={()=>action('trash',selected)}><Trash2 size={16}/> В корзину</button></div></div></div>}{renameOpen&&<div className="modal-backdrop" onClick={()=>!renameBusy&&setRenameOpen(false)}><div className="folder-dialog rename-dialog" onClick={e=>e.stopPropagation()}><div className="modal-head"><b>Переименовать файл</b><button className="icon-button" disabled={renameBusy} onClick={()=>setRenameOpen(false)}><X/></button></div><label>Новое имя файла</label><input autoFocus maxLength={240} value={renameValue} onChange={e=>setRenameValue(e.target.value)} onKeyDown={e=>{if(e.key==='Enter')saveRename();if(e.key==='Escape')setRenameOpen(false);}}/><p>Изменится отображаемое имя, оригинал в хранилище останется на месте.</p><div><button className="photo-secondary-btn" disabled={renameBusy} onClick={()=>setRenameOpen(false)}>Отмена</button><button className="photo-primary-btn" disabled={renameBusy||!renameValue.trim()||renameValue.trim()===selected?.original_name} onClick={saveRename}>{renameBusy?'Сохраняем…':'Сохранить'}</button></div></div></div>}
  </main>;
}
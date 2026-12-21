import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import exifr from 'exifr';
import {
  Aperture, Images, Video, CalendarDays, Heart, Trash2, Search, Upload,
  CloudUpload, HardDrive, Download, Sun, Moon, LogOut, ChevronLeft,
  ChevronRight, LoaderCircle, X, ImagePlus, RefreshCw, Menu, Check,
  AlertCircle, Film, RotateCcw, Settings, ArrowUpRight
} from 'lucide-react';

const WORKER_URL = (import.meta.env.VITE_WORKER_URL || '').replace(/\/+$/,'');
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
    xhr.send(form);
  });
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
  const isVideo=file.type.startsWith('video/');
  let meta={};
  if(!isVideo) { try { meta=await exifr.parse(file,{tiff:true,exif:true,xmp:true,iptc:false,icc:false})||{}; } catch {} }
  let duration=null,width=meta.ImageWidth||meta.ExifImageWidth||null,height=meta.ImageHeight||meta.ExifImageHeight||null;
  if(isVideo) {
    const url=URL.createObjectURL(file);
    try {
      const video=document.createElement('video'); video.preload='metadata'; video.src=url;
      await new Promise((resolve,reject)=>{video.onloadedmetadata=resolve;video.onerror=reject;});
      duration=Number.isFinite(video.duration)?video.duration:null;width=video.videoWidth;height=video.videoHeight;
    } catch {} finally { URL.revokeObjectURL(url); }
    return {captureAt:await videoCreationDate(file),duration,width,height,cameraMake:null,cameraModel:null};
  }
  return {captureAt:getCaptureDate(meta,file),duration,width,height,cameraMake:meta.Make||null,cameraModel:meta.Model||null};
}
async function makeThumbnail(file,isVideo) {
  let bitmap=null,url=null,video=null;
  try {
    let source;
    if(isVideo) {
      url=URL.createObjectURL(file); video=document.createElement('video');video.muted=true;video.playsInline=true;video.preload='metadata';video.src=url;
      await new Promise((resolve,reject)=>{video.onloadeddata=resolve;video.onerror=reject;});
      try { video.currentTime=Math.min(1,Math.max(0,(video.duration||1)/4)); await new Promise(resolve=>{video.onseeked=resolve;setTimeout(resolve,1200);}); } catch {}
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
  const [view,setView]=useState('all'),[type,setType]=useState('all'),[query,setQuery]=useState('');
  const [items,setItems]=useState([]),[stats,setStats]=useState(null),[loading,setLoading]=useState(false);
  const [uploading,setUploading]=useState(false),[uploadText,setUploadText]=useState(''),[uploadProgress,setUploadProgress]=useState(0),[uploadTransfer,setUploadTransfer]=useState(null),[uploadSummary,setUploadSummary]=useState(null);
  const [error,setError]=useState(''),[notice,setNotice]=useState(''),[selected,setSelected]=useState(null);
  const [month,setMonth]=useState(new Date().getMonth()),[year,setYear]=useState(new Date().getFullYear()),[selectedDay,setSelectedDay]=useState(null);
  const [mobileNav,setMobileNav]=useState(false),[settingsOpen,setSettingsOpen]=useState(false),[previewUrl,setPreviewUrl]=useState(null);
  const inputRef=useRef(null);
  const token=session?.access_token;
  useEffect(()=>{document.documentElement.dataset.theme=theme;try{localStorage.setItem('oriant-photos-theme',theme)}catch{}},[theme]);
  useEffect(()=>{try{const saved=localStorage.getItem('oriant-photos-session');if(saved){const parsed=JSON.parse(saved);if(parsed?.access_token)setSession(parsed);}}catch{}setAuthLoading(false);},[]);

  const api=useCallback(async(action,body={},method='POST',params={})=>{
    const url=new URL('/api/media',window.location.origin);
    if(method==='GET') Object.entries(params).forEach(([k,v])=>url.searchParams.set(k,String(v)));
    const response=await fetch(url,{method,headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},...(method==='POST'?{body:JSON.stringify({action,...body})}:{})});
    const data=await response.json().catch(()=>({}));
    if(!response.ok) throw new Error(data.error||'Ошибка запроса');
    return data;
  },[token]);

  useEffect(()=>{let active=true;setPreviewUrl(null);if(selected&&token){api('preview',{mediaId:selected.id}).then(data=>{if(active)setPreviewUrl(data.url)}).catch(e=>{if(active)setError(e.message)});}return()=>{active=false}},[selected?.id,token,api]);

  const load=useCallback(async()=>{
    if(!token){setItems([]);setStats(null);return;}
    setLoading(true);setError('');
    try {
      const params={view,limit:100,q:query};
      if(type!=='all'&&view==='all')params.type=type;
      const [list,summary]=await Promise.all([api('',{},'GET',params),api('stats',{},'POST')]);
      setItems(list.items||[]);setStats(summary);
    } catch(e){setError(e.message);}
    finally{setLoading(false);}
  },[token,view,type,query,api]);
  useEffect(()=>{const timer=setTimeout(load,query?250:0);return()=>clearTimeout(timer)},[load,query]);

  const refresh=()=>load();
  const notify=(message)=>{setNotice(message);setTimeout(()=>setNotice(''),4200);};
  async function signIn(e){
    e.preventDefault();setAuthError('');
    try{
      const response=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password})});
      const data=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(data.error||'Не удалось войти.');
      const nextSession={access_token:data.token,user:{email:'Oriant'}};
      localStorage.setItem('oriant-photos-session',JSON.stringify(nextSession));
      setSession(nextSession);setPassword('');
    }catch(err){setAuthError(err.message||'Неверный пароль.');}
  }
  async function signOut(){localStorage.removeItem('oriant-photos-session');setSession(null);setItems([]);setStats(null);}

  async function uploadFiles(fileList){
    const files=Array.from(fileList||[]);if(!files.length||!token)return;
    setView('uploads');setUploadSummary(null);setUploading(true);setUploadProgress(0);setUploadTransfer(null);setError('');
    let done=0,failed=0,skipped=0,ignored=0,processed=0;
    for(const file of files){
      let mediaId=null;
      try{
        if(file.size>5*1024**3)throw new Error(file.name+': файл больше 5 ГБ.');
        if(file.name.toLowerCase().endsWith('.zip')){
          if(!WORKER_URL)throw new Error('Сервис загрузки не настроен.');
          setUploadText('Отправка архива на сервер: '+file.name);
          const archiveForm=new FormData();archiveForm.append('file',file,file.name);
          const archiveResponse=await uploadWithProgress(WORKER_URL+'/upload-archive',archiveForm,token,(loaded,total)=>setUploadTransfer({loaded,total}));
          const archiveResult=await archiveResponse.json().catch(()=>({}));
          if(!archiveResponse.ok)throw new Error(archiveResult.error||'Не удалось передать ZIP-архив воркеру.');
          setUploadTransfer(null);setUploadText('Архив принят. Отдельный воркер распаковывает: '+file.name);
          let jobStatus=null;
          for(let attempt=0;attempt<360;attempt++){
            await new Promise(resolve=>setTimeout(resolve,2000));
            const statusResponse=await fetch(WORKER_URL+'/archive-job?id='+encodeURIComponent(archiveResult.jobId),{headers:{Authorization:'Bearer '+token}});
            const statusData=await statusResponse.json().catch(()=>({}));
            if(!statusResponse.ok)throw new Error(statusData.error||'Не удалось проверить статус распаковки.');
            if(statusData.status==='completed'){jobStatus=statusData;break;}
            if(statusData.status==='failed')throw new Error(statusData.error||'Отдельный воркер не смог распаковать архив.');
            setUploadText('Воркер распаковывает архив: '+file.name+' · '+(attempt+1)*2+' сек.');
          }
          if(!jobStatus)throw new Error('Архив принят сервером и продолжает обрабатываться. Его можно проверить позже в библиотеке.');
          done+=Number(jobStatus.result?.uploaded||0);skipped+=Number(jobStatus.result?.skipped||0);failed+=Number(jobStatus.result?.failed||0);ignored+=Number(jobStatus.result?.ignored||0);
          processed++;setUploadProgress(Math.round(processed/files.length*100));continue;
        }
        if(!file.type.startsWith('image/')&&!file.type.startsWith('video/'))throw new Error(file.name+': неподдерживаемый формат.');
        setUploadText('Подготовка: '+file.name);
        const meta=await readFileMetadata(file);
        if(!WORKER_URL)throw new Error('Сервис загрузки не настроен.');
        const form=new FormData();
        Object.entries({file_name:file.name,mime_type:file.type,size:String(file.size),capture_at:meta.captureAt,width:meta.width||'',height:meta.height||'',duration:meta.duration||'',camera_make:meta.cameraMake||'',camera_model:meta.cameraModel||''}).forEach(([k,v])=>form.append(k,String(v)));
        form.append('file',file,file.name);
        setUploadText('Загрузка: '+file.name);
        const response=await uploadWithProgress(WORKER_URL+'/upload',form,token,(loaded,total)=>setUploadTransfer({loaded,total}));
        const created=await response.json().catch(()=>({}));
        if(response.status===409){skipped++;processed++;setUploadProgress(Math.round((processed/files.length)*100));continue;}
        if(!response.ok)throw new Error(created.error||'Не удалось передать файл в хранилище.');
        mediaId=created.mediaId;
        setUploadText('Создание миниатюры: '+file.name);
        try {
          const thumb=await makeThumbnail(file,file.type.startsWith('video/'));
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
        } catch(thumbError) { console.warn('Thumbnail generation skipped:',thumbError); }
        done++;
      }catch(e){if(mediaId){try{await api('cancel-upload',{mediaId})}catch{}}failed++;setError(e.message||'Ошибка загрузки.');}
      processed++;
      setUploadProgress(Math.round((processed/files.length)*100));
    }
    setUploading(false);setUploadText('');setUploadTransfer(null);setUploadSummary({done,skipped,failed,ignored,total:files.length});
    if(done||skipped||failed||ignored)notify('Добавлено: '+done+' · пропущено дублей: '+skipped+(ignored?' · неподдерживаемых: '+ignored:'')+(failed?' · ошибок: '+failed:''));
    await load();
  }

  async function action(name,item,value){
    try{
      if(name==='download'){
        const data=await api('download',{mediaId:item.id});
        const a=document.createElement('a');a.href=data.url;a.download=item.original_name;a.target='_blank';a.rel='noopener';a.click();return;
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
    if(selectedDay){const d=new Date(item.capture_at||item.created_at);if(d.getFullYear()!==year||d.getMonth()!==month||d.getDate()!==selectedDay)return false;}
    return true;
  }),[items,selectedDay,year,month]);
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
  const pageTitle=view==='uploads'?'Загрузки':view==='trash'?'Недавно удалённые':view==='favorites'?'Избранное':view==='calendar'?'По датам':type==='image'?'Фотографии':type==='video'?'Видео':'Все файлы';

  if(authLoading)return <div className="loading-screen"><Aperture/><span>Загружаем Oriant Photos…</span></div>;
  if(!session)return <div className="auth-page"><div className="auth-card"><a className="brand" href="/"><span className="brand-mark"><Aperture/></span><span>ORIANT <b>PHOTOS</b></span></a><div className="auth-hero"><span className="eyebrow"><span className="live-dot"/> ЛИЧНЫЙ ФОТОАРХИВ</span><h1>Ваши моменты.<br/><em>Всегда рядом.</em></h1><p>Фотографии и видео в одном месте, аккуратно разложенные по датам съёмки.</p></div><form className="login-form" onSubmit={signIn}><label htmlFor="password">Пароль доступа</label><input id="password" type="password" autoComplete="current-password" required placeholder="Введите пароль" value={password} onChange={e=>setPassword(e.target.value)}/><button className="primary-button" type="submit">Войти <ArrowUpRight size={17}/></button>{authError&&<div className="inline-error"><AlertCircle size={15}/>{authError}</div>}<small>Закрытый личный фотоархив. Доступ только по паролю.</small></form><div className="auth-foot"><button className="theme-button" onClick={()=>setTheme(theme==='light'?'dark':'light')}>{theme==='light'?<Moon size={16}/>:<Sun size={16}/>} {theme==='light'?'Тёмная тема':'Светлая тема'}</button><span>Ваш архив остаётся личным</span></div></div></div>

  return <div className="app-shell">
    <aside className={'sidebar '+(mobileNav?'mobile-open':'')}>
      <a className="brand" href="#"><span className="brand-mark"><Aperture size={21}/></span><span>ORIANT <b>PHOTOS</b></span></a>
      <div className="side-label">БИБЛИОТЕКА</div>
      <nav className="nav-list">
        <button className={view==='all'&&type==='all'?'nav-item active':'nav-item'} onClick={()=>{setView('all');setType('all');setSelectedDay(null);setMobileNav(false)}}><Images size={18}/> Все файлы</button>
        <button className={view==='all'&&type==='image'?'nav-item active':'nav-item'} onClick={()=>{setView('all');setType('image');setSelectedDay(null);setMobileNav(false)}}><Aperture size={18}/> Фотографии</button>
        <button className={view==='all'&&type==='video'?'nav-item active':'nav-item'} onClick={()=>{setView('all');setType('video');setSelectedDay(null);setMobileNav(false)}}><Video size={18}/> Видео</button>
        <button className={view==='calendar'?'nav-item active':'nav-item'} onClick={()=>{setView('calendar');setType('all');setMobileNav(false)}}><CalendarDays size={18}/> По датам</button>
        <button className={view==='favorites'?'nav-item active':'nav-item'} onClick={()=>{setView('favorites');setType('all');setSelectedDay(null);setMobileNav(false)}}><Heart size={18}/> Избранное</button>
        <button className={view==='trash'?'nav-item active':'nav-item'} onClick={()=>{setView('trash');setType('all');setSelectedDay(null);setMobileNav(false)}}><Trash2 size={18}/> Корзина</button>
        <button className={view==='uploads'?'nav-item active':'nav-item'} onClick={()=>{setView('uploads');setMobileNav(false)}}><CloudUpload size={18}/> Загрузки {uploading&&<span className="nav-live-dot"/>}</button>
      </nav>
      <div className="sidebar-bottom">
        <div className="storage-card"><div className="storage-card-head"><HardDrive size={17}/><span>Хранилище</span></div><div className="storage-caption">{stats?.totals?.total_files||0} файлов · {formatBytes(stats?.totals?.total_bytes||0)}</div>{(stats?.storages||[]).map((s,i)=><div className="storage-line" key={s.name}><div><span>{s.name}</span><b>{formatBytes(s.used_bytes)}</b></div><div className="storage-track"><i style={{width:Math.min(100,Number(s.used_bytes||0)/1024**3*100)+'%'}}/></div></div>)}</div>
        <button className="nav-item" onClick={()=>setSettingsOpen(true)}><Settings size={18}/> Настройки</button>
        <div className="profile"><div className="avatar">{(session.user.email||'O')[0].toUpperCase()}</div><div><b>{session.user.email||'Oriant'}</b><span>Личный архив</span></div><button title="Выйти" onClick={signOut}><LogOut size={16}/></button></div>
      </div>
    </aside>
    <main className="main">
      <header className="topbar"><div className="top-left"><button className="mobile-menu" onClick={()=>setMobileNav(!mobileNav)}><Menu size={19}/></button><div className="breadcrumb">Моя библиотека <span>/</span> {pageTitle}</div></div><div className="top-actions"><label className="search"><Search size={17}/><input value={query} onChange={e=>setQuery(e.target.value)} placeholder="Поиск по архиву"/></label><button className="theme-button" onClick={()=>setTheme(theme==='light'?'dark':'light')} title="Переключить тему">{theme==='light'?<Moon size={17}/>:<Sun size={17}/>}</button><button className="upload-top" onClick={()=>inputRef.current?.click()} disabled={uploading}><Upload size={17}/> Загрузить</button></div></header>
      {view!=='uploads'&&<section className="welcome"><div><div className="eyebrow"><span className="live-dot"/> ВАШ ЛИЧНЫЙ АРХИВ</div><h1>Воспоминания,<br/><em>собранные вместе.</em></h1><p>Фотографии и видео в одном месте. Найдите любой момент по дате съёмки.</p></div><div className="welcome-art"><div className="art-orbit orbit-one"/><div className="art-orbit orbit-two"/><div className="art-core"><Aperture size={45}/></div><div className="art-dot dot-one"/><div className="art-dot dot-two"/></div></section>
      {uploading&&<div className="upload-progress"><div className="progress-copy"><span><LoaderCircle size={15} className="spin"/> {uploadText||'Загрузка файлов…'}</span><b>{uploadTransfer?.total?Math.round(uploadTransfer.loaded/uploadTransfer.total*100)+'%':uploadProgress+'%'}</b></div><div className="progress-track"><i style={{width:(uploadTransfer?.total?Math.round(uploadTransfer.loaded/uploadTransfer.total*100):uploadProgress)+'%'}}/></div>{uploadTransfer?.total>0&&<div className="progress-bytes">{formatBytes(uploadTransfer.loaded)} из {formatBytes(uploadTransfer.total)} загружено</div>}</div>}
      {error&&<div className="alert-error"><AlertCircle size={17}/><span>{error}</span><button onClick={()=>setError('')}><X size={16}/></button></div>}
      {notice&&<div className="alert-success"><Check size={17}/>{notice}</div>}
      {view==='uploads'&&<section className="uploads-page"><div className="section-heading"><div><h2>Загрузки</h2><p>Передача файлов и распаковка ZIP-архивов</p></div><CloudUpload size={21}/></div><div className="upload-workspace">{uploading?<><div className="upload-workspace-icon"><LoaderCircle className="spin" size={25}/></div><div className="upload-workspace-title"><h3>Загрузка выполняется</h3><span>{uploadText||'Подготовка файлов…'}</span></div><div className="upload-progress upload-progress-large"><div className="progress-copy"><span>{uploadTransfer?.total?'Передача данных на сервер':'Текущий этап'}</span><b>{uploadTransfer?.total?Math.round(uploadTransfer.loaded/uploadTransfer.total*100)+'%':uploadProgress+'%'}</b></div><div className="progress-track"><i className={!uploadTransfer?.total?'indeterminate':''} style={{width:(uploadTransfer?.total?Math.round(uploadTransfer.loaded/uploadTransfer.total*100):uploadProgress)+'%'}}/></div>{uploadTransfer?.total>0&&<div className="progress-bytes">{formatBytes(uploadTransfer.loaded)} из {formatBytes(uploadTransfer.total)} загружено</div>}</div><div className="upload-stage-note"><span className="live-dot"/> Не закрывайте страницу до завершения обработки.</div></>:uploadSummary?<><div className="upload-workspace-icon completed"><Check size={25}/></div><div className="upload-workspace-title"><h3>Последняя загрузка завершена</h3><span>Обработка выбранных файлов закончена.</span></div><div className="upload-results"><div><b>{uploadSummary.done}</b><span>Добавлено</span></div><div><b>{uploadSummary.skipped}</b><span>Дубликаты</span></div><div><b>{uploadSummary.failed}</b><span>Ошибки</span></div><div><b>{uploadSummary.ignored}</b><span>Пропущено</span></div></div><button className="primary-button" onClick={()=>inputRef.current?.click()}><CloudUpload size={17}/> Загрузить ещё</button></>:<><div className="upload-workspace-icon"><CloudUpload size={25}/></div><div className="upload-workspace-title"><h3>Пока нет активных загрузок</h3><span>Здесь будет отображаться ход передачи файлов и распаковки архивов.</span></div><button className="primary-button" onClick={()=>inputRef.current?.click()}><CloudUpload size={17}/> Выбрать файлы или ZIP</button></>}</div></section>}
      {view!=='uploads'&&<section className="content-grid">
        <div className="main-column">
          <div className="section-heading"><div><h2>{pageTitle}</h2><p>{items.length} {items.length===1?'элемент':items.length<5?'элемента':'элементов'} в выбранном разделе</p></div><div className="heading-actions"><button className="icon-button" onClick={refresh} title="Обновить"><RefreshCw size={16}/></button><button className="filter-button" onClick={()=>setSelectedDay(null)}>{selectedDay?'Сбросить дату':'Все даты'}</button></div></div>
          {view==='calendar'&&<div className="calendar-wide"><div className="month-switch"><button onClick={()=>changeMonth(-1)}><ChevronLeft size={17}/></button><b>{MONTHS[month]} {year}</b><button onClick={()=>changeMonth(1)}><ChevronRight size={17}/></button></div><div className="calendar-grid">{DAYS.map(d=><span className="weekday" key={d}>{d}</span>)}{calendar.map((day,i)=>{const key=year+'-'+month+'-'+day;const has=day&&(counts[key]||0)>0;return <button key={i} disabled={!day} onClick={()=>setSelectedDay(day)} className={'day '+(!day?'blank':'')+(selectedDay===day?' picked':'')+(has?' has-items':'')}>{day||''}{has&&<i/>}</button>})}</div><div className="calendar-note"><span className="today-dot"/> Дни с точкой содержат файлы</div></div>}
          {view!=='calendar'&&<div className="tabs"><button className={type==='all'?'tab selected':'tab'} onClick={()=>setType('all')}>Все файлы</button><button className={type==='image'?'tab selected':'tab'} onClick={()=>setType('image')}>Фотографии</button><button className={type==='video'?'tab selected':'tab'} onClick={()=>setType('video')}>Видео</button></div>}
          {loading?<div className="gallery-empty"><LoaderCircle className="spin" size={27}/><p>Загружаем библиотеку…</p></div>:visibleItems.length===0?<div className="gallery-empty"><div className="empty-icon"><ImagePlus size={27}/><span><Film size={15}/></span></div><h3>{view==='trash'?'Корзина пуста':query?'Ничего не найдено':'Здесь появятся ваши воспоминания'}</h3><p>{view==='trash'?'Удалённые файлы будут храниться здесь, пока вы не удалите их навсегда.':'Загрузите фотографии, видео или ZIP-архив — воркер распакует его автоматически.'}</p>{view==='all'&&<button className="primary-button" onClick={()=>inputRef.current?.click()}><CloudUpload size={17}/> Выбрать файлы или ZIP</button>}</div>:<div className="date-groups">{groupedItems.map(group=><section className="date-group" key={group.key}><div className="date-group-heading"><h3>{group.title}</h3><span>{group.items.length} {group.items.length===1?'файл':group.items.length<5?'файла':'файлов'}</span></div><div className="media-grid">{group.items.map(item=><article className="media-card" key={item.id}><button className="media-preview" onClick={()=>setSelected(item)}>{item.thumbnail_url?<img src={item.thumbnail_url} loading="lazy" alt={item.original_name}/>:<div className="thumb-fallback">{item.media_type==='video'?<Video/>:<Images/>}</div>}{item.media_type==='video'&&<span className="video-chip"><Film size={12}/>{item.duration_seconds?Math.floor(item.duration_seconds/60)+':'+String(Math.floor(item.duration_seconds%60)).padStart(2,'0'):'Видео'}</span>}</button><div className="media-info"><div><b title={item.original_name}>{item.original_name}</b><span>{dateLabel(item.capture_at||item.created_at)} · {formatBytes(item.file_size_bytes)}</span></div><button className={'favorite-button '+(item.is_favorite?'favorited':'')} onClick={()=>action('favorite',item,!item.is_favorite)} title="Избранное"><Heart size={16} fill={item.is_favorite?'currentColor':'none'}/></button></div>{view==='trash'&&<div className="trash-actions"><button onClick={()=>action('restore',item)}><RotateCcw size={14}/> Восстановить</button><button onClick={()=>action('delete-permanently',item)}><Trash2 size={14}/> Удалить навсегда</button></div>}</article>)}</div></section>)}</div>}
        </div>
        <aside className="calendar-panel"><div className="calendar-head"><div><h2>Календарь</h2><p>Навигация по датам съёмки</p></div><CalendarDays size={19}/></div><div className="month-switch"><button onClick={()=>changeMonth(-1)}><ChevronLeft size={17}/></button><b>{MONTHS[month]} {year}</b><button onClick={()=>changeMonth(1)}><ChevronRight size={17}/></button></div><div className="calendar-grid">{DAYS.map(d=><span className="weekday" key={d}>{d}</span>)}{calendar.map((day,i)=>{const key=year+'-'+month+'-'+day;const has=day&&(counts[key]||0)>0;return <button key={i} disabled={!day} onClick={()=>{setView('calendar');setSelectedDay(day)}} className={'day '+(!day?'blank':'')+(selectedDay===day?' picked':'')+(has?' has-items':'')}>{day||''}{has&&<i/>}</button>})}</div><div className="calendar-note"><span className="today-dot"/> Дни с загруженными файлами</div><div className="calendar-divider"/><div className="date-summary"><span>ВЫБРАННЫЙ ПЕРИОД</span><b>{selectedDay?selectedDay+' '+MONTHS[month]+' '+year:MONTHS[month]+' '+year}</b><small>{selectedDay?(counts[year+'-'+month+'-'+selectedDay]||0)+' файлов в этот день':'Выберите день, чтобы отфильтровать архив'}</small></div></aside>
      </section>}
      <footer>Oriant Photos <span>·</span> Ваши воспоминания остаются личными <span className="footer-right">{stats?.totals?.total_files||0} файлов · {formatBytes(stats?.totals?.total_bytes||0)}</span></footer>
    </main>
    <input ref={inputRef} type="file" multiple accept="image/*,video/*,.zip,application/zip,application/x-zip-compressed" hidden onChange={e=>{uploadFiles(e.target.files);e.target.value='';}}/>
    {selected&&<div className="modal-backdrop" onClick={()=>setSelected(null)}><div className="preview-modal" onClick={e=>e.stopPropagation()}><div className="modal-head"><div><b>{selected.original_name}</b><span>{dateLabel(selected.capture_at||selected.created_at)} · {formatBytes(selected.file_size_bytes)}</span></div><button className="icon-button" onClick={()=>setSelected(null)}><X/></button></div><div className="modal-media">{selected.media_type==='video'?<video controls autoPlay playsInline src={previewUrl||undefined}/>:<img src={previewUrl||selected.thumbnail_url||''} alt={selected.original_name}/>}</div><div className="modal-actions"><button className="secondary-button" onClick={()=>action('download',selected)}><Download size={16}/> Скачать оригинал</button><button className="secondary-button" onClick={()=>action('favorite',selected,!selected.is_favorite)}><Heart size={16}/> {selected.is_favorite?'Убрать из избранного':'В избранное'}</button><button className="danger-button" onClick={()=>action('trash',selected)}><Trash2 size={16}/> В корзину</button></div></div></div>}
    {settingsOpen&&<div className="modal-backdrop" onClick={()=>setSettingsOpen(false)}><div className="settings-modal" onClick={e=>e.stopPropagation()}><div className="modal-head"><b>Настройки</b><button className="icon-button" onClick={()=>setSettingsOpen(false)}><X/></button></div><div className="settings-row"><div><b>Оформление</b><span>Выберите тему интерфейса</span></div><button className="secondary-button" onClick={()=>setTheme(theme==='light'?'dark':'light')}>{theme==='light'?<Moon size={16}/>:<Sun size={16}/>} {theme==='light'?'Тёмная':'Светлая'}</button></div><div className="settings-row"><div><b>Аккаунт</b><span>{session.user.email}</span></div><button className="secondary-button" onClick={signOut}><LogOut size={16}/> Выйти</button></div><div className="settings-row"><div><b>Хранилища</b><span>Photos 001 и Photos 002</span></div><HardDrive size={18}/></div></div></div>}
  </div>;
}

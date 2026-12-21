import { useMemo, useState } from 'react';
import {
  Aperture, Archive, CalendarDays, ChevronDown, ChevronLeft, ChevronRight,
  CloudUpload, Film, FolderHeart, HardDrive, Image as ImageIcon, Search,
  Settings2, SlidersHorizontal, Upload, Video
} from 'lucide-react';

const monthNames = ['Январь','Февраль','Март','Апрель','Май','Июнь','Июль','Август','Сентябрь','Октябрь','Ноябрь','Декабрь'];
const weekdays = ['Пн','Вт','Ср','Чт','Пт','Сб','Вс'];

function App() {
  const now = new Date();
  const [month, setMonth] = useState(now.getMonth());
  const [year, setYear] = useState(now.getFullYear());
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('Все файлы');
  const [selectedFiles, setSelectedFiles] = useState([]);
  const [dragging, setDragging] = useState(false);

  const calendar = useMemo(() => {
    const first = new Date(year, month, 1);
    const offset = (first.getDay() + 6) % 7;
    const count = new Date(year, month + 1, 0).getDate();
    return [...Array(offset).fill(null), ...Array.from({ length: count }, (_, i) => i + 1)];
  }, [month, year]);

  const changeMonth = (step) => {
    const date = new Date(year, month + step, 1);
    setMonth(date.getMonth());
    setYear(date.getFullYear());
  };

  const addFiles = (files) => {
    setSelectedFiles(Array.from(files || []).map(file => ({ name: file.name, size: file.size })));
  };

  const formatSize = (bytes) => bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(0)} КБ`
    : `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="#"><span className="brand-mark"><Aperture size={21}/></span><span>oriant<span className="brand-light"> photos</span></span></a>
        <div className="side-label">БИБЛИОТЕКА</div>
        <nav className="nav-list">
          <button className="nav-item active"><ImageIcon size={18}/> Все фотографии</button>
          <button className="nav-item"><Video size={18}/> Видео</button>
          <button className="nav-item"><CalendarDays size={18}/> По датам</button>
          <button className="nav-item"><FolderHeart size={18}/> Избранное</button>
          <button className="nav-item"><Archive size={18}/> Недавно удалённые</button>
        </nav>
        <div className="sidebar-bottom">
          <div className="storage-card">
            <div className="storage-icon"><HardDrive size={17}/></div>
            <div className="storage-title">Облачное хранилище</div>
            <div className="storage-caption">2 подключённых хранилища</div>
            <div className="storage-track"><span /></div>
            <div className="storage-caption">Использование появится после загрузки файлов</div>
          </div>
          <button className="nav-item"><Settings2 size={18}/> Настройки</button>
          <div className="profile"><div className="avatar">O</div><div><b>Oriant</b><span>Личный архив</span></div><ChevronDown size={16}/></div>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div className="breadcrumb">Моя библиотека <span>/</span> Все фотографии</div>
          <div className="top-actions">
            <label className="search"><Search size={17}/><input value={query} onChange={e => setQuery(e.target.value)} placeholder="Поиск по архиву"/></label>
            <button className="upload-top" onClick={() => document.getElementById('file-input').click()}><Upload size={17}/> Загрузить</button>
          </div>
        </header>

        <section className="welcome">
          <div><div className="eyebrow">ВАШ ЛИЧНЫЙ АРХИВ</div><h1>Воспоминания,<br/><em>собранные вместе.</em></h1><p>Фотографии и видео в одном месте. Найдите любой момент по дате съёмки.</p></div>
          <div className="welcome-art"><div className="art-orbit orbit-one"/><div className="art-orbit orbit-two"/><div className="art-core"><Aperture size={48}/></div><div className="art-dot dot-one"/><div className="art-dot dot-two"/></div>
        </section>

        <section className="content-grid">
          <div className="main-column">
            <div className="section-heading"><div><h2>Ваша библиотека</h2><p>Все ваши снимки и видео в хронологическом порядке</p></div><button className="filter-button"><SlidersHorizontal size={16}/> Фильтры</button></div>
            <div className="tabs">
              {['Все файлы','Фотографии','Видео'].map(item => <button key={item} className={kind === item ? 'tab selected' : 'tab'} onClick={() => setKind(item)}>{item}</button>)}
            </div>
            <div className="empty-gallery">
              <div className="empty-icon"><ImageIcon size={27}/><span><Film size={16}/></span></div>
              <h3>Здесь появятся ваши воспоминания</h3>
              <p>Загрузите фотографии или видео с телефона, камеры или компьютера.</p>
              <button className="primary-button" onClick={() => document.getElementById('file-input').click()}><CloudUpload size={17}/> Выбрать файлы</button>
              <span className="empty-hint">Поддерживаются изображения и видео</span>
            </div>
          </div>

          <aside className="calendar-panel">
            <div className="calendar-head"><div><h2>Календарь</h2><p>Навигация по датам съёмки</p></div><CalendarDays size={19}/></div>
            <div className="month-switch"><button onClick={() => changeMonth(-1)} aria-label="Предыдущий месяц"><ChevronLeft size={17}/></button><b>{monthNames[month]} {year}</b><button onClick={() => changeMonth(1)} aria-label="Следующий месяц"><ChevronRight size={17}/></button></div>
            <div className="calendar-grid">{weekdays.map(d => <span className="weekday" key={d}>{d}</span>)}{calendar.map((day, i) => <span key={i} className={day === now.getDate() && month === now.getMonth() && year === now.getFullYear() ? 'day today' : day ? 'day' : 'day blank'}>{day || ''}</span>)}</div>
            <div className="calendar-note"><span className="today-dot"/> Сегодня</div>
            <div className="calendar-divider"/>
            <div className="date-summary"><span>ВЫБРАННЫЙ ПЕРИОД</span><b>{monthNames[month]} {year}</b><small>Пока нет загруженных файлов</small></div>
          </aside>
        </section>

        {selectedFiles.length > 0 && <div className="selection-panel"><b>Выбрано файлов: {selectedFiles.length}</b><span>{selectedFiles.slice(0,3).map(f => f.name).join(' · ')}</span><button onClick={() => setSelectedFiles([])}>Очистить</button></div>}
        <input id="file-input" type="file" multiple accept="image/*,video/*" hidden onChange={e => addFiles(e.target.files)}/>
        <footer>Oriant Photos <span>·</span> Ваши воспоминания остаются личными</footer>
      </main>
    </div>
  );
}

export default App;
import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './styles.css';

function DiagnosticScreen({ title, message }) {
  return (
    <main style={{minHeight:'100vh',padding:'28px 20px',display:'grid',placeItems:'center',background:'#f7fbfa',color:'#172b2b',fontFamily:'system-ui,sans-serif'}}>
      <section style={{width:'min(560px,100%)',padding:24,border:'1px solid #e4eeec',borderRadius:16,background:'#fff',boxShadow:'0 16px 42px rgba(31,91,85,.07)'}}>
        <h2 style={{margin:'0 0 10px',fontSize:20}}>Oriant Photos — ошибка запуска</h2>
        <p style={{margin:'0 0 14px',fontSize:14}}>{title}</p>
        <pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere',fontSize:12,color:'#a33',background:'#fff4f2',padding:12,borderRadius:8}}>{message || 'Подробности ошибки недоступны.'}</pre>
        <p style={{fontSize:12,color:'#718584'}}>Сделайте скриншот этого сообщения и отправьте его в чат.</p>
      </section>
    </main>
  );
}

class AppErrorBoundary extends React.Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error, info) { console.error('Oriant Photos render error:', error, info); }
  render() {
    if (this.state.error) return <DiagnosticScreen title="Не удалось отобразить интерфейс." message={this.state.error.stack || this.state.error.message} />;
    return this.props.children;
  }
}

window.addEventListener('error', (event) => {
  console.error('Oriant Photos window error:', event.error || event.message);
});
window.addEventListener('unhandledrejection', (event) => {
  console.error('Oriant Photos unhandled rejection:', event.reason);
});

createRoot(document.getElementById('root')).render(
  <AppErrorBoundary><React.StrictMode><App /></React.StrictMode></AppErrorBoundary>
);

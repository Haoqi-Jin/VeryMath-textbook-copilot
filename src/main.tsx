import React from 'react';
import ReactDOM from 'react-dom/client';
import 'katex/dist/katex.min.css';
import App from './App';
import BtwWindow from './components/BtwWindow';
import './styles.css';
import './course-layout.css';

const search = new URLSearchParams(window.location.search);
const btwBranch = search.get('view') === 'btw' ? search.get('branch') || '' : null;

ReactDOM.createRoot(document.getElementById('root')!).render(
  btwBranch !== null ? <BtwWindow branchId={btwBranch} /> : <React.StrictMode><App /></React.StrictMode>,
);

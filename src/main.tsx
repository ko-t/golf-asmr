import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { WorkspaceView } from './ui/workspace-view';
import './styles.css';

const rootElement = document.getElementById('root');
if (rootElement !== null) {
  createRoot(rootElement).render(
    <StrictMode>
      <WorkspaceView />
    </StrictMode>
  );
}

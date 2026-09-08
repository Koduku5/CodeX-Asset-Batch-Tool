import React from 'react';
import { createRoot } from 'react-dom/client';
import '@/styles/globals.css';
import '@/features/workbench/workbench-generation-batch-workspace.css';
import { TooltipProvider } from '@/components/ui/tooltip';
import { GenerationWorkspace } from '@/features/generation/generation-workspace';
import { createGenerationPromptSource } from '@/features/prompt-studio/generation-prompt-source';
const notify = () => {};
createRoot(document.getElementById('root')!).render(<TooltipProvider><main className="studio-control-theme dark" style={{padding:24,height:'100vh',background:'#080b10'}}><GenerationWorkspace active={false} activeTask={null} projectId={null} notify={notify} runTask={async()=>false} promptSource={createGenerationPromptSource(null)}/></main></TooltipProvider>);

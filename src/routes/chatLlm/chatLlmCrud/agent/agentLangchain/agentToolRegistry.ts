import { AgentToolDefinition } from './agentToolTypes';
import { createImageToTextTool } from './agentToolImageToText';
import { completeGoalTool } from './tools/completeGoalTool';
import { currentTimeTool } from './tools/currentTimeTool';
import { executeScriptTool } from './tools/executeScriptTool';
import { failGoalTool } from './tools/failGoalTool';
import { listWorkspaceFilesTool } from './tools/listWorkspaceFilesTool';
import { noopTool } from './tools/noopTool';
import { postMessageTool } from './tools/postMessageTool';
import { searchAllDomainsTool } from './tools/searchAllDomainsTool';
import { searchInfoVaultTool } from './tools/searchInfoVaultTool';
import { searchLifeEventsTool } from './tools/searchLifeEventsTool';
import { searchMemoTool } from './tools/searchMemoTool';
import { searchNotesTool } from './tools/searchNotesTool';
import { searchTasksTool } from './tools/searchTasksTool';
import { writeMemoryTool } from './tools/writeMemoryTool';

const builtInTools: AgentToolDefinition[] = [
    searchNotesTool,
    searchTasksTool,
    searchLifeEventsTool,
    searchInfoVaultTool,
    searchMemoTool,
    searchAllDomainsTool,
    writeMemoryTool,
    listWorkspaceFilesTool,
    createImageToTextTool(),
    executeScriptTool,
    postMessageTool,
    completeGoalTool,
    failGoalTool,
    currentTimeTool,
    noopTool,
];

export class AgentToolRegistry {
    private toolsMap = new Map<string, AgentToolDefinition>();

    constructor() {
        for (const toolDef of builtInTools) {
            this.toolsMap.set(toolDef.name, toolDef);
        }
    }

    public register(toolDef: AgentToolDefinition) {
        this.toolsMap.set(toolDef.name, toolDef);
    }

    public getTool(name: string): AgentToolDefinition | undefined {
        const key = (name || '').toLowerCase().trim();
        if (['python', 'node', 'script', 'execute_script', 'run_script', 'shell_execute', 'shell'].includes(key)) {
            return this.toolsMap.get('execute_script');
        }
        if (['list_files', 'list_workspace', 'workspace_files', 'list_workspace_files'].includes(key)) {
            return this.toolsMap.get('list_workspace_files');
        }
        if (['image_to_text', 'ocr_image', 'ocr', 'vision_ocr', 'image_ocr'].includes(key)) {
            return this.toolsMap.get('image_to_text');
        }
        return this.toolsMap.get(name);
    }

    public getAllTools(): AgentToolDefinition[] {
        return Array.from(this.toolsMap.values());
    }

    public getToolDescriptions(): string {
        return this.getAllTools()
            .map((toolDef) => {
                return `- ${toolDef.name}: ${toolDef.description}`;
            })
            .join('\n');
    }
}

export const defaultAgentToolRegistry = new AgentToolRegistry();

import { z } from 'zod';

export const searchNotesSchema = z.object({
    query: z.string().optional().describe('Text to search in personal notes. Omit to use the current goal title.'),
});

export const searchTasksSchema = z.object({
    query: z.string().optional().describe('Text to search in tasks. Omit to use the current goal title.'),
});

export const searchLifeEventsSchema = z.object({
    query: z.string().optional().describe('Text to search in life events. Omit to use the current goal title.'),
});

export const searchInfoVaultSchema = z.object({
    query: z.string().optional().describe('Text to search in the info vault. Omit to use the current goal title.'),
});

export const searchMemoSchema = z.object({
    query: z.string().optional().describe('Text to search in memos. Omit to use the current goal title.'),
});

export const searchAllDomainsSchema = z.object({
    query: z.string().optional().describe('Text to search across notes, tasks, memos, life events, and info vault.'),
});

export const writeMemorySchema = z.object({
    memoryKey: z.string().optional().describe('Short key for this memory'),
    memoryContent: z.string().describe('Fact or observation to store'),
    memoryType: z.enum(['fact', 'observation', 'plan', 'result', 'other']).optional().describe('Kind of memory'),
});

export const listWorkspaceFilesSchema = z.object({});

export const imageToTextSchema = z.object({
    relativePath: z.string().optional().describe('Workspace path to the image. Omit to use the newest image.'),
    imagePath: z.string().optional().describe('Alias for relativePath'),
    filePath: z.string().optional().describe('Alias for relativePath'),
    fileName: z.string().optional().describe('Image file name in the workspace'),
});

export const executeScriptSchema = z.object({
    code: z.string().optional().describe('Full Node or Python source. The script must exit and must not listen on ports 2000, 2001, 3000, 3010, or 3011.'),
    script: z.string().optional().describe('Alias for code'),
    fileName: z.string().optional().describe('Script file name ending in .js or .py'),
    scriptType: z.enum(['node', 'python']).optional().describe('node or python'),
    reason: z.string().optional().describe('What the script should do, used when code is missing or incomplete'),
});

export const postMessageSchema = z.object({
    message: z.string().describe('Text to post in the chat thread'),
});

export const completeGoalSchema = z.object({
    goalResult: z.string().describe('Final result summary for the current goal'),
});

export const failGoalSchema = z.object({
    goalResult: z.string().describe('Why the current goal failed'),
});

export const currentTimeSchema = z.object({});

export const noopSchema = z.object({});

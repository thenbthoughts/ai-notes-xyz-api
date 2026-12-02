import { searchMemoSchema } from '../agentToolSchemas';
import { AgentToolDefinition } from '../agentToolTypes';
import { runDomainSearch } from './runDomainSearch';

export const searchMemoTool: AgentToolDefinition = {
    name: 'search_memo',
    description: 'Search personal memo notes',
    schema: searchMemoSchema,
    execute: async (ctx, args) => {
        return runDomainSearch({
            ctx,
            args,
            source: 'memo',
            toolName: 'search_memo',
        });
    },
};

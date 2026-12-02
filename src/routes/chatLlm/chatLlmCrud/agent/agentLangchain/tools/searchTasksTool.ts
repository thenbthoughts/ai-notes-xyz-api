import { searchTasksSchema } from '../agentToolSchemas';
import { AgentToolDefinition } from '../agentToolTypes';
import { runDomainSearch } from './runDomainSearch';

export const searchTasksTool: AgentToolDefinition = {
    name: 'search_tasks',
    description: 'Search user task records',
    schema: searchTasksSchema,
    execute: async (ctx, args) => {
        return runDomainSearch({
            ctx,
            args,
            source: 'tasks',
            toolName: 'search_tasks',
        });
    },
};

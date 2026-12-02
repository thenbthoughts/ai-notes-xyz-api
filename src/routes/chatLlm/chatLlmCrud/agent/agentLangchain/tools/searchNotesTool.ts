import { searchNotesSchema } from '../agentToolSchemas';
import { AgentToolDefinition } from '../agentToolTypes';
import { runDomainSearch } from './runDomainSearch';

export const searchNotesTool: AgentToolDefinition = {
    name: 'search_notes',
    description: 'Search personal notes in database',
    schema: searchNotesSchema,
    execute: async (ctx, args) => {
        return runDomainSearch({
            ctx,
            args,
            source: 'notes',
            toolName: 'search_notes',
        });
    },
};

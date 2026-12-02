import { searchLifeEventsSchema } from '../agentToolSchemas';
import { AgentToolDefinition } from '../agentToolTypes';
import { runDomainSearch } from './runDomainSearch';

export const searchLifeEventsTool: AgentToolDefinition = {
    name: 'search_life_events',
    description: 'Search user life events',
    schema: searchLifeEventsSchema,
    execute: async (ctx, args) => {
        return runDomainSearch({
            ctx,
            args,
            source: 'lifeEvents',
            toolName: 'search_life_events',
        });
    },
};

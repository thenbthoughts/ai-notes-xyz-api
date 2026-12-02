import { noopSchema } from '../agentToolSchemas';
import { AgentToolDefinition } from '../agentToolTypes';

export const noopTool: AgentToolDefinition = {
    name: 'noop',
    description: 'Pass control to next tick',
    schema: noopSchema,
    execute: async () => {
        return {
            success: true,
            action: 'noop',
            resultSummary: 'Noop executed',
        };
    },
};

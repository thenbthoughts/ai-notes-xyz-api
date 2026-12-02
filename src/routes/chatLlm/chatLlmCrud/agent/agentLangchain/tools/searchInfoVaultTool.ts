import { searchInfoVaultSchema } from '../agentToolSchemas';
import { AgentToolDefinition } from '../agentToolTypes';
import { runDomainSearch } from './runDomainSearch';

export const searchInfoVaultTool: AgentToolDefinition = {
    name: 'search_info_vault',
    description: 'Search info vault knowledge base',
    schema: searchInfoVaultSchema,
    execute: async (ctx, args) => {
        return runDomainSearch({
            ctx,
            args,
            source: 'infoVault',
            toolName: 'search_info_vault',
        });
    },
};

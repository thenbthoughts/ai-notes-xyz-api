import { ModelAgentMemory } from '../../../../../../schema/schemaChatLlm/SchemaAgent/SchemaAgentMemory.schema';
import { searchAllAgentDomains } from '../agentDomainAccess';
import { searchAllDomainsSchema } from '../agentToolSchemas';
import { AgentToolDefinition } from '../agentToolTypes';
import { writeUpdate } from '../../agentWork/agentWriteUpdate';

export const searchAllDomainsTool: AgentToolDefinition = {
    name: 'search_all_domains',
    description:
        'Search notes, tasks, memos, life events, and info vault together. Prefer this first for broad personal questions (e.g. "how to improve my life").',
    schema: searchAllDomainsSchema,
    execute: async (ctx, args) => {
        const query = typeof args.query === 'string' ? args.query : ctx.currentGoal.title;
        const hits = await searchAllAgentDomains({
            userId: ctx.userId,
            query,
            limitPerSource: 6,
        });

        const bySource: Record<string, number> = {};
        for (const h of hits) {
            bySource[h.source] = (bySource[h.source] || 0) + 1;
        }

        const hitText = hits.length
            ? hits.map((h) => `- [${h.source}] ${h.title}: ${h.summary}`).join('\n')
            : 'No results across domains.';

        const topSnippets = hits
            .slice(0, 3)
            .map((h) => `[${h.source}] ${h.title}: ${(h.summary || '').slice(0, 100)}`)
            .join(' | ');

        await ModelAgentMemory.create({
            agentInstanceId: ctx.agentInstanceId,
            userId: ctx.userId,
            threadId: ctx.threadId,
            key: `search_all_${ctx.tickNumber}`,
            content: `Query: ${query}\nCounts: ${JSON.stringify(bySource)}\n${hitText}`.slice(0, 8000),
            memoryType: 'observation',
            createdAtUtc: new Date(),
            updatedAtUtc: new Date(),
        });

        for (const h of hits.slice(0, 16)) {
            await ModelAgentMemory.create({
                agentInstanceId: ctx.agentInstanceId,
                userId: ctx.userId,
                threadId: ctx.threadId,
                key: `citation_${h.source}_${h.id}`.slice(0, 120),
                content: JSON.stringify({
                    source: h.source,
                    id: h.id,
                    title: h.title,
                    summary: (h.summary || '').slice(0, 400),
                }),
                memoryType: 'observation',
                createdAtUtc: new Date(),
                updatedAtUtc: new Date(),
            });
        }

        await writeUpdate({
            agentInstanceId: ctx.agentInstanceId,
            userId: ctx.userId,
            threadId: ctx.threadId,
            updateType: 'domain_search',
            message: `Searched all domains: ${hits.length} hit(s)`,
            goalId: ctx.currentGoal._id,
            tickNumber: ctx.tickNumber,
            payload: { source: 'all', hitsCount: hits.length, query, bySource },
        });

        const counts = Object.entries(bySource)
            .map(([k, v]) => `${k}:${v}`)
            .join(', ');
        let resultSummary = `Multi-domain search found ${hits.length} items (${counts || 'none'})`;
        if (topSnippets) {
            resultSummary = `${resultSummary} — ${topSnippets}`;
        }

        return {
            success: true,
            action: 'search_all_domains',
            resultSummary: resultSummary.slice(0, 1500),
            payload: { hitsCount: hits.length, bySource, results: hits },
        };
    },
};

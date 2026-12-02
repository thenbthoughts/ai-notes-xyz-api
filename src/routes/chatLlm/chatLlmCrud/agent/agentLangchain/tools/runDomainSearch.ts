import { ModelAgentMemory } from '../../../../../../schema/schemaChatLlm/SchemaAgent/SchemaAgentMemory.schema';
import { searchAgentDomain, AgentDomainSearchSource } from '../agentDomainAccess';
import { AgentToolContext } from '../agentToolTypes';
import { writeUpdate } from '../../agentWork/agentWriteUpdate';

export const runDomainSearch = async (params: {
    ctx: AgentToolContext;
    args: Record<string, unknown>;
    source: AgentDomainSearchSource;
    toolName: string;
}) => {
    const { ctx, args, source, toolName } = params;
    const query = typeof args.query === 'string' ? args.query : ctx.currentGoal.title;
    const hits = await searchAgentDomain({
        userId: ctx.userId,
        source,
        query,
        limit: 8,
    });

    const hitText = hits.length
        ? hits.map((h) => `- [${h.source}] ${h.title}: ${h.summary}`).join('\n')
        : 'No results.';

    const topSnippets = hits
        .slice(0, 3)
        .map((h) => `${h.title}: ${(h.summary || '').slice(0, 120)}`)
        .join(' | ');

    await ModelAgentMemory.create({
        agentInstanceId: ctx.agentInstanceId,
        userId: ctx.userId,
        threadId: ctx.threadId,
        key: `search_${source}_${ctx.tickNumber}`,
        content: `Query: ${query}\n${hitText}`.slice(0, 8000),
        memoryType: 'observation',
        createdAtUtc: new Date(),
        updatedAtUtc: new Date(),
    });

    for (const h of hits.slice(0, 8)) {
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
        message: `Searched ${source}: ${hits.length} hit(s)`,
        goalId: ctx.currentGoal._id,
        tickNumber: ctx.tickNumber,
        payload: { source, hitsCount: hits.length, query },
    });

    let resultSummary = `Searched ${source} found ${hits.length} items`;
    if (topSnippets) {
        resultSummary = `${resultSummary} — ${topSnippets}`;
    }

    return {
        success: true,
        action: toolName,
        resultSummary: resultSummary.slice(0, 1500),
        payload: { source, hitsCount: hits.length, results: hits },
    };
};

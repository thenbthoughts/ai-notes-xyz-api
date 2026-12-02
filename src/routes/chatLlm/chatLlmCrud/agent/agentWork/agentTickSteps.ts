import mongoose from 'mongoose';
import axios from 'axios';

import { ModelChatLlm } from '../../../../../schema/schemaChatLlm/SchemaChatLlm.schema';
import { ModelAgentInstance } from '../../../../../schema/schemaChatLlm/SchemaAgent/SchemaAgentInstance.schema';
import { ModelAgentGoal } from '../../../../../schema/schemaChatLlm/SchemaAgent/SchemaAgentGoal.schema';
import { IAgentGoal } from '../../../../../types/typesSchema/typesChatLlm/typesAgent/SchemaAgentGoal.types';
import { IAgentInstance } from '../../../../../types/typesSchema/typesChatLlm/typesAgent/SchemaAgentInstance.types';
import { ModelAgentMemory } from '../../../../../schema/schemaChatLlm/SchemaAgent/SchemaAgentMemory.schema';
import { ModelAgentUpdate } from '../../../../../schema/schemaChatLlm/SchemaAgent/SchemaAgentUpdate.schema';
import { ModelUserApiKey } from '../../../../../schema/schemaUser/SchemaUserApiKey.schema';
import { getApiKeyByObject } from '../../../../../utils/llm/llmCommonFunc';
import { getLlmConfig } from '../../chatUtils/chatLlmGetLlmConfig';
import { agentTaskFilesDir, getAgentShellConfig } from '../agentUtils/agentShell/agentShellWorkspace';
import {
    AGENT_WORKSPACE_CONTAINER_STORAGE,
    AGENT_WORKSPACE_SHELL_PREFIX,
} from '../../../../../utils/agentWorkspace/agentWorkspacePaths';
import {
    AGENT_SHELL_CONTEXT_FILE_LIMIT,
    normalizeAgentShellListing,
    type AgentShellListEntry,
} from '../agentUtils/agentShell/agentShellListing';
import writeAgentLog, { type AgentLogContext } from '../agentUtils/agentWriteLog';
import { buildAgentContextPack } from '../agentUtils/agentContextWindow';
import { writeUpdate } from './agentWriteUpdate';
import {
    detectSourcesSeenInMemory,
    formatMemorySummary,
    listWorkspaceDeliverables,
    filterNewDeliverables,
    fileSizeChangedFromBaseline,
    namedOutputFilesInGoalText,
    namedOutputsEmptyOnDisk,
    inferExpectedDeliverableExts,
    goalRequiresCodeDeliverable,
    goalRequiresDatabaseDeliverable,
    hasDatabaseDeliverableEvidence,
    toolTouchedWorkspaceFile,
    mergeStdoutDeliverables,
    looksLikeUnexecutedToolPlan,
    looksLikeIncompleteProgress,
    synthesizeAgentAnswer,
} from './agentPlanVerify';
import {
    expansionExpectsWorkspaceFile,
    formatChildResultsPack,
    formatExpansionForPrompt,
    loadGoalExpansion,
} from '../agentPlan/agentGoalExpand';
import {
    formatActiveSkillsBlock,
    listEnabledSkillsForUser,
    resolveSkillsToLoad,
} from '../../agentSkills/agentSkillsLib';
import { persistAgentFinalWithCitations } from './agentFinalPersist';
import {
    agentRunTag,
    ensureAgentTerminalChatMessage,
} from '../agentUtils/ensureAgentTerminalChatMessage';
import {
    budgetLimitsFromAgentDoc,
    computeAgentBudgetStatus,
    formatAgentBudgetContext,
} from '../agentStats/agentBudget';

type AgentCitation = {
    source: string;
    id: string;
    title: string;
    summary: string;
};

const toId = (id: mongoose.Types.ObjectId | string): mongoose.Types.ObjectId =>
    typeof id === 'string' ? new mongoose.Types.ObjectId(id) : id;

const namedFilesFromGoalContext = (params: {
    title?: string;
    description?: string;
    outputFormat?: string;
    suggestedApproach?: string;
    expectations?: string[];
    acceptanceChecks?: string[];
}): string[] =>
    namedOutputFilesInGoalText(
        [
            params.title || '',
            params.description || '',
            params.outputFormat || '',
            params.suggestedApproach || '',
            ...(params.expectations || []),
            ...(params.acceptanceChecks || []),
        ].join('\n')
    );

/** Full execute_script stdout from update payloads — not the 200-char log line. */
const toolStdoutFromUpdates = (
    updates: Array<{ updateType?: string; message?: string; payload?: unknown }>
): string =>
    updates
        .filter(
            (u) =>
                u.updateType === 'tool_result' ||
                u.updateType === 'script_executed' ||
                u.updateType === 'error'
        )
        .map((u) => {
            const p = (u.payload || {}) as Record<string, unknown>;
            const full = typeof p.toolResultSummary === 'string' ? p.toolResultSummary : '';
            return full.trim() || String(u.message || '');
        })
        .filter(Boolean)
        .join('\n')
        .slice(0, 8000);

const loadAgent = async (agentRunId: mongoose.Types.ObjectId | string): Promise<IAgentInstance> => {
    const agent = await ModelAgentInstance.findById(toId(agentRunId));
    if (!agent) {
        throw new Error(`Agent run not found: ${String(agentRunId)}`);
    }
    return agent;
};

const loadCurrentGoal = async (
    agentRunId: mongoose.Types.ObjectId
): Promise<IAgentGoal | null> => {
    const goals = await ModelAgentGoal.find({ agentInstanceId: agentRunId }).sort({
        orderIndex: 1,
        createdAtUtc: 1,
    });

    // Prefer leaf work: pending/in_progress goals that have no unfinished children.
    const open = goals.filter((g) => g.status === 'in_progress' || g.status === 'pending');
    for (const g of open) {
        const children = goals.filter(
            (c) => c.parentGoalId && String(c.parentGoalId) === String(g._id)
        );
        if (children.length === 0) {
            return g;
        }
        const unfinished = children.filter(
            (c) => c.status === 'pending' || c.status === 'in_progress'
        );
        if (unfinished.length > 0) {
            // Work a child first
            const childOpen = unfinished.find((c) => c.status === 'in_progress') || unfinished[0];
            return childOpen;
        }
        // All children done — promote parent if still open
        return g;
    }
    return null;
};

/** Parents with finished children stay open so the parent can run with a child-results pack. */
const writeChildResultIntoParentContext = async (params: {
    agentRunId: mongoose.Types.ObjectId;
    userId: mongoose.Types.ObjectId;
    threadId: mongoose.Types.ObjectId;
    completedGoal: IAgentGoal;
}): Promise<void> => {
    const { agentRunId, userId, threadId, completedGoal } = params;
    if (!completedGoal.parentGoalId) return;

    const childId = String(completedGoal._id);
    const now = new Date();
    const childPayload = {
        goalId: childId,
        title: completedGoal.title,
        description: completedGoal.description || '',
        status: completedGoal.status,
        result: (completedGoal.result || '').slice(0, 8000),
        completedAtUtc: completedGoal.completedAtUtc || now,
    };

    await ModelAgentMemory.findOneAndUpdate(
        {
            agentInstanceId: agentRunId,
            key: `child_result_${childId}`,
        },
        {
            $set: {
                userId,
                threadId,
                content: JSON.stringify(childPayload).slice(0, 12000),
                memoryType: 'result',
                updatedAtUtc: now,
            },
            $setOnInsert: { createdAtUtc: now },
        },
        { upsert: true }
    );

    const siblings = await ModelAgentGoal.find({
        agentInstanceId: agentRunId,
        parentGoalId: completedGoal.parentGoalId,
    }).sort({ orderIndex: 1 });

    const pack = formatChildResultsPack(
        siblings.map((s) => ({
            _id: s._id,
            title: s.title,
            description: s.description,
            status: s.status,
            result: s.result,
        }))
    );

    await ModelAgentMemory.findOneAndUpdate(
        {
            agentInstanceId: agentRunId,
            key: `parent_context_${String(completedGoal.parentGoalId)}`,
        },
        {
            $set: {
                userId,
                threadId,
                content: pack,
                memoryType: 'result',
                updatedAtUtc: now,
            },
            $setOnInsert: { createdAtUtc: now },
        },
        { upsert: true }
    );
};

const loadChildResultsPackForGoal = async (
    agentRunId: mongoose.Types.ObjectId,
    goal: IAgentGoal
): Promise<string> => {
    const children = await ModelAgentGoal.find({
        agentInstanceId: agentRunId,
        parentGoalId: goal._id,
    }).sort({ orderIndex: 1 });
    if (children.length === 0) return '';

    const mem = await ModelAgentMemory.findOne({
        agentInstanceId: agentRunId,
        key: `parent_context_${String(goal._id)}`,
    });
    if (mem?.content) return mem.content.slice(0, 12000);

    return formatChildResultsPack(
        children.map((s) => ({
            _id: s._id,
            title: s.title,
            description: s.description,
            status: s.status,
            result: s.result,
        }))
    );
};

const collectCitationsFromMemories = (
    memories: Array<{ key: string; content: string }>
): AgentCitation[] => {
    const out: AgentCitation[] = [];
    const seen = new Set<string>();
    for (const m of memories) {
        if (!/^citation_/i.test(m.key)) continue;
        try {
            const parsed = JSON.parse(m.content) as AgentCitation;
            if (!parsed?.source || !parsed?.id) continue;
            const k = `${parsed.source}:${parsed.id}`;
            if (seen.has(k)) continue;
            seen.add(k);
            out.push({
                source: String(parsed.source),
                id: String(parsed.id),
                title: String(parsed.title || '').slice(0, 200),
                summary: String(parsed.summary || '').slice(0, 400),
            });
        } catch {
            /* ignore */
        }
    }
    return out.slice(0, 24);
};

/**
 * Claim the agent run for one isolated tick. Increments tickCount.
 * Returns false if another worker holds the lock or run is not pending.
 * Recovers stale locks (hung shell / crashed worker) after 5 minutes.
 */
export const agentTickClaim = async (
    agentRunId: mongoose.Types.ObjectId | string
): Promise<boolean> => {
    const now = new Date();
    const id = toId(agentRunId);
    const staleBefore = new Date(now.getTime() - 5 * 60 * 1000);
    await ModelAgentInstance.updateOne(
        {
            _id: id,
            status: 'pending',
            statusIsRunning: true,
            updatedAtUtc: { $lt: staleBefore },
        },
        {
            $set: {
                statusIsRunning: false,
                updatedAtUtc: now,
            },
        }
    );

    const agent = await ModelAgentInstance.findOneAndUpdate(
        {
            _id: id,
            status: 'pending',
            statusIsRunning: false,
            cancellationRequestedUtc: null,
        },
        {
            $set: {
                statusIsRunning: true,
                updatedAtUtc: now,
            },
            $inc: { tickCount: 1 },
        },
        { new: true }
    );
    return Boolean(agent);
};

/** If cancellation was requested, fail the run and post a terminal message. */
export const agentTickHandleCancel = async (
    agentRunId: mongoose.Types.ObjectId | string
): Promise<boolean> => {
    const agent = await loadAgent(agentRunId);
    if (!agent.cancellationRequestedUtc) {
        return false;
    }

    const id = agent._id as mongoose.Types.ObjectId;
    await ModelAgentInstance.findByIdAndUpdate(id, {
        $set: {
            status: 'failed',
            brainStep: 'done',
            statusIsRunning: false,
            updatedAtUtc: new Date(),
        },
    });
    await writeUpdate({
        agentInstanceId: id,
        userId: agent.userId,
        threadId: agent.threadId,
        updateType: 'status',
        message: 'Agent stopped upon user request.',
        tickNumber: agent.tickCount || 0,
        payload: { brainStep: 'done' },
    });
    await writeAgentLog({
        agentInstanceId: id,
        userId: agent.userId,
        threadId: agent.threadId,
        action: 'agent_stopped',
        message: 'Agent stopped upon user request.',
        tickNumber: agent.tickCount || 0,
    });
    await ensureAgentTerminalChatMessage({
        agentInstanceId: id,
        userId: agent.userId,
        threadId: agent.threadId,
        outcome: 'failed',
        reason: 'Agent stopped upon user request.',
    });
    return true;
};

/** If no open goals remain, mark success and post terminal message. */
export const agentTickFinishIfDone = async (
    agentRunId: mongoose.Types.ObjectId | string
): Promise<boolean> => {
    const agent = await loadAgent(agentRunId);
    const id = agent._id as mongoose.Types.ObjectId;
    const goals = await ModelAgentGoal.find({ agentInstanceId: id }).sort({ orderIndex: 1 });
    const currentGoal = goals.find((g) => g.status === 'in_progress' || g.status === 'pending');
    if (currentGoal) {
        return false;
    }

    const budget = computeAgentBudgetStatus({
        totalTokens: agent.totalTokens || 0,
        tickCount: agent.tickCount || 0,
        limits: budgetLimitsFromAgentDoc(agent),
    });

    const completedCount = goals.filter((g) => g.status === 'completed').length;
    const summary = `Completed ${completedCount} of ${goals.length} goals.`;
    await ModelAgentInstance.findByIdAndUpdate(id, {
        $set: {
            status: 'success',
            brainStep: 'done',
            statusIsRunning: false,
            summary: summary.slice(0, 4000),
            lastTickAtUtc: new Date(),
            updatedAtUtc: new Date(),
        },
    });
    await writeUpdate({
        agentInstanceId: id,
        userId: agent.userId,
        threadId: agent.threadId,
        updateType: 'status',
        message: 'All goals completed. Agent finished.',
        tickNumber: agent.tickCount || 0,
        payload: { brainStep: 'done' },
    });
    await writeAgentLog({
        agentInstanceId: id,
        userId: agent.userId,
        threadId: agent.threadId,
        action: 'agent_completed',
        message: 'All goals completed. Agent finished.',
        tickNumber: agent.tickCount || 0,
        payload: { summary, budget: formatAgentBudgetContext(budget) },
    });
    await ensureAgentTerminalChatMessage({
        agentInstanceId: id,
        userId: agent.userId,
        threadId: agent.threadId,
        outcome: 'success',
        reason: summary,
    });
    // Update progress file for multi-message threads
    try {
        const { writeProgressFile } = await import('../agentUtils/agentProgress/agentProgressFile');
        await writeProgressFile({
            threadId: agent.threadId,
            agentInstanceId: id,
            userId: agent.userId,
            logCtx: { agentInstanceId: id, userId: agent.userId, threadId: agent.threadId, tickNumber: agent.tickCount || 0 },
        });
    } catch (e) {
        console.error('writeProgressFile on finish failed:', e);
    }
    return true;
};

type WorkspaceBaseline = { paths: Set<string>; sizesByName: Map<string, number> };

const sizesMapFromRecord = (sizes: Record<string, number>): Map<string, number> => {
    const m = new Map<string, number>();
    for (const [k, v] of Object.entries(sizes || {})) {
        const name = String(k || '')
            .replace(/\\/g, '/')
            .toLowerCase()
            .split('/')
            .pop();
        if (name && typeof v === 'number') m.set(name, v);
    }
    return m;
};

const parseBaselineContent = (
    content: string
): { paths: string[]; sizes: Record<string, number> } => {
    try {
        const parsed = JSON.parse(content);
        if (Array.isArray(parsed)) {
            return { paths: parsed.map((p) => String(p)), sizes: {} };
        }
        if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { paths?: unknown }).paths)) {
            const sizesRaw = (parsed as { sizes?: unknown }).sizes;
            const sizes =
                sizesRaw && typeof sizesRaw === 'object' && !Array.isArray(sizesRaw)
                    ? (sizesRaw as Record<string, number>)
                    : {};
            return {
                paths: ((parsed as { paths: unknown[] }).paths || []).map((p) => String(p)),
                sizes,
            };
        }
    } catch {
        /* ignore */
    }
    return { paths: [], sizes: {} };
};

const loadOrInitWorkspaceBaseline = async (
    agent: IAgentInstance,
    listing: Array<{ relativePath: string; pathInAgentFolder?: string; isDir?: boolean; size?: number }>
): Promise<WorkspaceBaseline> => {
    const id = agent._id as mongoose.Types.ObjectId;
    const existing = await ModelAgentMemory.findOne({
        agentInstanceId: id,
        key: 'workspace_baseline_files',
    }).lean();

    const listingPaths = (listing || [])
        .filter((f) => f && !f.isDir && (f.size || 0) > 0)
        .flatMap((f) => {
            const rel = String(f.relativePath || '').replace(/\\/g, '/');
            const short = String(f.pathInAgentFolder || rel.split('/').pop() || '').replace(/\\/g, '/');
            return [rel, short].filter(Boolean);
        });
    const listingSizes: Record<string, number> = {};
    for (const f of listing || []) {
        if (!f || f.isDir || !(f.size || 0)) continue;
        const short = String(f.pathInAgentFolder || f.relativePath || '')
            .replace(/\\/g, '/')
            .split('/')
            .pop();
        if (short) listingSizes[short.toLowerCase()] = f.size || 0;
    }

    if (existing?.content) {
        const parsed = parseBaselineContent(existing.content);
        const base = new Set(parsed.paths.map((p) => String(p).replace(/\\/g, '/').toLowerCase()));
        // Empty baseline locked before fixture uploads synced — refresh with uploads/ only.
        // Never absorb agent-created outputs into the baseline (that hides deliverables) for first-turn fixture sync.
        // For multi-conversation follow-ups, empty baseline with existing non-upload files means prior deliverables exist — treat them as baseline.
        if (base.size === 0 && listingPaths.length > 0) {
            const uploadOnly = listingPaths.filter((p) => /(^|\/)uploads\//i.test(p));
            if (uploadOnly.length === 0) {
                // Follow-up conversation: prior workspace files exist, set baseline to full listing so new deliverables are correctly detected
                const nowFollowUp = new Date();
                await ModelAgentMemory.findOneAndUpdate(
                    { agentInstanceId: id, key: 'workspace_baseline_files' },
                    {
                        $set: {
                            userId: agent.userId,
                            threadId: agent.threadId,
                            content: JSON.stringify({ paths: listingPaths, sizes: listingSizes }).slice(0, 12000),
                            memoryType: 'fact',
                            updatedAtUtc: nowFollowUp,
                        },
                        $setOnInsert: { createdAtUtc: nowFollowUp },
                    },
                    { upsert: true }
                );
                return {
                    paths: new Set(listingPaths.map((p) => p.toLowerCase())),
                    sizesByName: sizesMapFromRecord(listingSizes),
                };
            }
            const now = new Date();
            const uploadSizes: Record<string, number> = {};
            for (const p of uploadOnly) {
                const name = p.replace(/\\/g, '/').split('/').pop() || '';
                if (name && listingSizes[name.toLowerCase()] != null) {
                    uploadSizes[name.toLowerCase()] = listingSizes[name.toLowerCase()];
                }
            }
            await ModelAgentMemory.findOneAndUpdate(
                { agentInstanceId: id, key: 'workspace_baseline_files' },
                {
                    $set: {
                        userId: agent.userId,
                        threadId: agent.threadId,
                        content: JSON.stringify({ paths: uploadOnly, sizes: uploadSizes }).slice(0, 12000),
                        memoryType: 'fact',
                        updatedAtUtc: now,
                    },
                    $setOnInsert: { createdAtUtc: now },
                },
                { upsert: true }
            );
            return {
                paths: new Set(uploadOnly.map((p) => p.toLowerCase())),
                sizesByName: sizesMapFromRecord(uploadSizes),
            };
        }
        return { paths: base, sizesByName: sizesMapFromRecord(parsed.sizes) };
    }

    const now = new Date();
    await ModelAgentMemory.findOneAndUpdate(
        { agentInstanceId: id, key: 'workspace_baseline_files' },
        {
            $set: {
                userId: agent.userId,
                threadId: agent.threadId,
                content: JSON.stringify({ paths: listingPaths, sizes: listingSizes }).slice(0, 12000),
                memoryType: 'fact',
                updatedAtUtc: now,
            },
            $setOnInsert: { createdAtUtc: now },
        },
        { upsert: true }
    );
    return {
        paths: new Set(listingPaths.map((p) => p.toLowerCase())),
        sizesByName: sizesMapFromRecord(listingSizes),
    };
};

const loadShellListing = async (agent: IAgentInstance) => {
    const agentShellDir = agentTaskFilesDir(String(agent.threadId));
    let shellWorkspaceListing: AgentShellListEntry[] = [];
    let containerWorkingDir = `${AGENT_WORKSPACE_CONTAINER_STORAGE}/${AGENT_WORKSPACE_SHELL_PREFIX}`;
    let agentFolderAbsolutePath = `${AGENT_WORKSPACE_CONTAINER_STORAGE}/${agentShellDir}`;

    try {
        const apiKeyDoc = await ModelUserApiKey.findOne({ userId: agent.userId });
        if (apiKeyDoc) {
            const apiKey = getApiKeyByObject(apiKeyDoc);
            const shell = getAgentShellConfig(apiKey);
            if (shell) {
                const shellRes = await axios.get(
                    `${shell.baseUrl.replace(/\/+$/, '')}/api/shell-engine/file/list`,
                    {
                        // Fetch extra so after ignore-filters we can still keep 100 newest.
                        params: { relativeDir: agentShellDir, maxFiles: 500 },
                        timeout: 10_000,
                        headers: { 'X-API-Token': shell.token },
                        validateStatus: () => true,
                    }
                );
                if (shellRes.status === 200 && shellRes.data && typeof shellRes.data === 'object') {
                    const body = shellRes.data as Record<string, unknown>;
                    shellWorkspaceListing = normalizeAgentShellListing({
                        rawFiles: body.files,
                        agentShellDir,
                        limit: AGENT_SHELL_CONTEXT_FILE_LIMIT,
                    });
                    for (const entry of shellWorkspaceListing) {
                        const abs = entry.absolutePath;
                        if (abs.includes('/agent/')) {
                            const idx = abs.indexOf('/agent/');
                            containerWorkingDir = abs.slice(0, idx);
                            agentFolderAbsolutePath = abs.slice(
                                0,
                                idx + `/agent/${agent.threadId}`.length
                            );
                            break;
                        }
                        if (abs.includes(`/${AGENT_WORKSPACE_SHELL_PREFIX}/`)) {
                            const idx = abs.indexOf(`/${AGENT_WORKSPACE_SHELL_PREFIX}/`);
                            containerWorkingDir = abs.slice(
                                0,
                                idx + `/${AGENT_WORKSPACE_SHELL_PREFIX}`.length
                            );
                        }
                    }
                }
            }
        }
    } catch (e) {
        console.warn('Failed to fetch dynamic shell file structure for tick:', e);
    }

    return { shellWorkspaceListing, containerWorkingDir, agentFolderAbsolutePath };
};

/** Synthesize final answer for current goal (loads everything from agent run id). */
export const agentTickSynthesize = async (
    agentRunId: mongoose.Types.ObjectId | string,
    reason?: string
): Promise<void> => {
    const agent = await loadAgent(agentRunId);
    const id = agent._id as mongoose.Types.ObjectId;
    const tickNumber = agent.tickCount || 0;
    const currentGoal = await loadCurrentGoal(id);
    if (!currentGoal) {
        throw new Error('No current goal for synthesize');
    }

    const isChildGoal = Boolean(currentGoal.parentGoalId);

    const llmConfig = await getLlmConfig({ threadId: agent.threadId });
    if (!llmConfig) {
        throw new Error('No LLM config available for agent tick');
    }

    const skillBodies = await listEnabledSkillsForUser(agent.userId);
    const activeSkillNames = Array.isArray(agent.activeSkillNames) ? [...agent.activeSkillNames] : [];
    const activeSkillsBlock = formatActiveSkillsBlock(
        resolveSkillsToLoad(skillBodies, activeSkillNames)
    );

    const freshMemories = await ModelAgentMemory.find({ agentInstanceId: id })
        .sort({ createdAtUtc: -1 })
        .limit(40);
    const memMapped = freshMemories.map((m) => ({
        key: m.key,
        memoryType: m.memoryType,
        content: m.content,
    }));
    const citations = collectCitationsFromMemories(memMapped);
    const sourcesSeen = detectSourcesSeenInMemory(memMapped);
    const briefMem = freshMemories.find((m) => m.key === 'research_brief');
    const confidence: 'low' | 'medium' | 'high' =
        sourcesSeen.length >= 3 || (briefMem && sourcesSeen.length >= 2)
            ? 'high'
            : sourcesSeen.length >= 1 || Boolean(briefMem)
              ? 'medium'
              : 'low';

    const logCtx: AgentLogContext = {
        agentInstanceId: id,
        userId: agent.userId,
        threadId: agent.threadId,
        goalId: currentGoal._id as mongoose.Types.ObjectId,
        tickNumber,
    };

    const synthContextPack = await buildAgentContextPack({
        logCtx,
        agentInstanceId: id,
        userId: agent.userId,
        threadId: agent.threadId,
    });

    const budgetContext = formatAgentBudgetContext(
        computeAgentBudgetStatus({
            totalTokens: agent.totalTokens || 0,
            tickCount: tickNumber,
            limits: budgetLimitsFromAgentDoc(agent),
        })
    );

    // Only stream a chat row for the last open goal of the run (never for child goals).
    // Final agent_success tagging + dedupe happens in ensureAgentTerminalChatMessage on exit —
    // that prevents duplicate "success" bubbles (synthesize + terminal ensure).
    const allGoals = await ModelAgentGoal.find({ agentInstanceId: id }).select('_id status').lean();
    const otherOpenGoals = allGoals.filter(
        (g) =>
            String(g._id) !== String(currentGoal._id) &&
            (g.status === 'pending' || g.status === 'in_progress')
    );
    const shouldPostChat = !isChildGoal && otherOpenGoals.length === 0;

    let placeholderId: mongoose.Types.ObjectId | null = null;
    if (shouldPostChat) {
        const placeholder = await ModelChatLlm.create({
            type: 'text',
            content: 'AI generating in progress…',
            userId: agent.userId,
            threadId: agent.threadId,
            isAi: true,
            tags: ['agent', 'finalize', 'streaming', agentRunTag(id)],
            aiModelProvider: llmConfig.provider || '',
            aiModelName: llmConfig.model || '',
            createdAtUtc: new Date(),
            updatedAtUtc: new Date(),
        });
        placeholderId = placeholder._id as mongoose.Types.ObjectId;

        await writeUpdate({
            agentInstanceId: id,
            userId: agent.userId,
            threadId: agent.threadId,
            updateType: 'synthesize',
            message: 'Writing answer…',
            goalId: currentGoal._id as mongoose.Types.ObjectId,
            tickNumber,
            payload: { streaming: true, chatMessageId: String(placeholderId) },
        });
    } else {
        await writeUpdate({
            agentInstanceId: id,
            userId: agent.userId,
            threadId: agent.threadId,
            updateType: 'synthesize',
            message: isChildGoal
                ? `Writing sub-goal result (no chat post): ${currentGoal.title}`
                : `Writing goal result (deferred chat until run ends): ${currentGoal.title}`,
            goalId: currentGoal._id as mongoose.Types.ObjectId,
            tickNumber,
            payload: { streaming: false, childGoal: isChildGoal, deferredChat: !shouldPostChat },
        });
    }

    const goalExpansionDoc = await loadGoalExpansion(currentGoal._id as mongoose.Types.ObjectId);
    const goalExpansion = formatExpansionForPrompt(goalExpansionDoc);
    const childResultsPack = await loadChildResultsPackForGoal(id, currentGoal);

    const expectedExtsSynth = inferExpectedDeliverableExts({
        title: currentGoal.title,
        description: currentGoal.description || '',
        acceptanceChecks: goalExpansionDoc?.acceptanceChecks,
        expectations: goalExpansionDoc?.expectations as string[] | undefined,
        outputFormat: goalExpansionDoc?.outputFormat,
        suggestedApproach: goalExpansionDoc?.suggestedApproach,
    });
    const { shellWorkspaceListing: synthListing } = await loadShellListing(agent);
    const synthBaseline = await loadOrInitWorkspaceBaseline(agent, synthListing);
    const recentSynthUpdates = await ModelAgentUpdate.find({ agentInstanceId: id })
        .sort({ createdAtUtc: -1 })
        .limit(12);
    const synthToolSummary = [
        toolStdoutFromUpdates(recentSynthUpdates),
        formatMemorySummary(memMapped).slice(0, 8000),
        recentSynthUpdates.map((u) => `- [${u.updateType}] ${u.message}`).join('\n').slice(0, 4000),
    ]
        .filter(Boolean)
        .join('\n');
    const synthTouched = toolTouchedWorkspaceFile({
        lastToolSummary: synthToolSummary,
        listing: synthListing,
        baselineSizesByName: synthBaseline.sizesByName,
    });
    const synthKeepNamed = namedFilesFromGoalContext({
        title: currentGoal.title,
        description: currentGoal.description || '',
        outputFormat: goalExpansionDoc?.outputFormat,
        suggestedApproach: goalExpansionDoc?.suggestedApproach,
        expectations: goalExpansionDoc?.expectations as string[] | undefined,
        acceptanceChecks: goalExpansionDoc?.acceptanceChecks,
    });
    const expectedDiskDeliverables = mergeStdoutDeliverables({
        deliverables: filterNewDeliverables(
            listWorkspaceDeliverables(synthListing, { expectedExts: expectedExtsSynth }),
            synthBaseline.paths,
            synthKeepNamed,
            synthBaseline.sizesByName
        ),
        toolSummary: synthToolSummary,
        baselinePaths: synthBaseline.paths,
        expectedExts: expectedExtsSynth,
    });
    // Citation list: all new non-helpers (not just expected exts) so synthesize cannot invent a .py when only .js was gated.
    let verifiedDiskDeliverables = mergeStdoutDeliverables({
        deliverables: filterNewDeliverables(
            listWorkspaceDeliverables(synthListing),
            synthBaseline.paths,
            synthKeepNamed,
            synthBaseline.sizesByName
        ),
        toolSummary: synthToolSummary,
        baselinePaths: synthBaseline.paths,
    });
    if (verifiedDiskDeliverables.length === 0 && synthTouched) {
        verifiedDiskDeliverables = listWorkspaceDeliverables(synthListing)
            .filter((d) =>
                fileSizeChangedFromBaseline(d.pathInAgentFolder, d.size, synthBaseline.sizesByName)
            )
            .slice(0, 12);
    }
    if (verifiedDiskDeliverables.length === 0) {
        verifiedDiskDeliverables = expectedDiskDeliverables;
    }
    verifiedDiskDeliverables = mergeStdoutDeliverables({
        deliverables: verifiedDiskDeliverables,
        toolSummary: synthToolSummary,
        baselinePaths: synthBaseline.paths,
    });

    const synthGoalBlob = [
        currentGoal.title || '',
        currentGoal.description || '',
        goalExpansionDoc?.suggestedApproach || '',
        ...(goalExpansionDoc?.acceptanceChecks || []),
        ...(Array.isArray(goalExpansionDoc?.expectations) ? goalExpansionDoc.expectations : []),
    ].join('\n');
    const synthNeedsCode = goalRequiresCodeDeliverable(synthGoalBlob);
    const synthNeedsDb = goalRequiresDatabaseDeliverable(synthGoalBlob);
    const synthCodeDeliverables = listWorkspaceDeliverables(synthListing).filter((d) =>
        /\.(js|mjs|cjs|ts|py)$/i.test(d.pathInAgentFolder.split('/').pop() || '')
    );

    const synthEmptyNamed = namedOutputsEmptyOnDisk(synthListing, synthKeepNamed).filter(
        (n) =>
            !verifiedDiskDeliverables.some(
                (d) =>
                    d.size > 0 &&
                    (d.pathInAgentFolder.replace(/\\/g, '/').split('/').pop() || '').toLowerCase() ===
                        n.toLowerCase()
            )
    );

    // Hard stop: do not claim success for a file goal when the expected file is missing.
    if (
        expansionExpectsWorkspaceFile(goalExpansionDoc, `${currentGoal.title}\n${currentGoal.description || ''}`) &&
        ((!isChildGoal &&
            expectedDiskDeliverables.length === 0 &&
            verifiedDiskDeliverables.length === 0 &&
            !synthTouched) ||
            (synthNeedsCode && synthCodeDeliverables.length === 0) ||
            (synthNeedsDb && !hasDatabaseDeliverableEvidence(synthListing, verifiedDiskDeliverables)) ||
            synthEmptyNamed.length > 0)
    ) {
        const budgetNow = computeAgentBudgetStatus({
            totalTokens: agent.totalTokens || 0,
            tickCount: tickNumber,
            limits: budgetLimitsFromAgentDoc(agent),
        });
        if (!budgetNow.maxExceeded) {
            await writeUpdate({
                agentInstanceId: id,
                userId: agent.userId,
                threadId: agent.threadId,
                updateType: 'verify',
                message: `Blocked finalize — expected deliverable missing (${expectedExtsSynth.join('|') || 'file'}). Continuing.`,
                goalId: currentGoal._id as mongoose.Types.ObjectId,
                tickNumber,
            });
            if (placeholderId) {
                try {
                    await ModelChatLlm.findByIdAndDelete(placeholderId);
                } catch {
                    /* ignore */
                }
            }
            // Clear streaming placeholder and force another tool tick instead of hallucinating.
            await ModelAgentInstance.findByIdAndUpdate(id, {
                $set: {
                    brainStep: 'use_tool',
                    statusIsRunning: false,
                    updatedAtUtc: new Date(),
                },
            });
            return;
        }
    }

    let answer = '';
    try {
        answer = await synthesizeAgentAnswer({
            logCtx,
            llmConfig,
            goalTitle: currentGoal.title,
            goalDescription: currentGoal.description || currentGoal.title,
            memorySummary: formatMemorySummary(memMapped),
            pastChatSummary: synthContextPack.actions
                .filter((a) => a.kind === 'chat_user' || a.kind === 'chat_assistant')
                .slice(-20)
                .map((a) => `${a.kind === 'chat_user' ? 'user' : 'assistant'}: ${a.body}`)
                .join('\n')
                .slice(0, 3000),
            contextPack: synthContextPack.formatted,
            chatMessages: synthContextPack.chatWindow,
            activeSkillsBlock,
            chatMessageId: placeholderId || undefined,
            budgetContext,
            goalExpansion,
            childResultsPack: childResultsPack || undefined,
            verifiedDiskDeliverables,
        });
    } catch (synthErr) {
        if (placeholderId) {
            try {
                await ModelChatLlm.findByIdAndDelete(placeholderId);
            } catch (e) {
                console.error('Failed to delete failed synthesize placeholder:', e);
            }
        }
        throw synthErr;
    }

    if (looksLikeUnexecutedToolPlan(answer) || looksLikeIncompleteProgress(answer)) {
        const budgetNow = computeAgentBudgetStatus({
            totalTokens: agent.totalTokens || 0,
            tickCount: tickNumber,
            limits: budgetLimitsFromAgentDoc(agent),
        });
        if (!budgetNow.maxExceeded) {
            await writeUpdate({
                agentInstanceId: id,
                userId: agent.userId,
                threadId: agent.threadId,
                updateType: 'verify',
                message: looksLikeUnexecutedToolPlan(answer)
                    ? 'Blocked finalize — synthesize returned an unexecuted tool plan. Running execute_script instead.'
                    : 'Blocked finalize — synthesize was a progress report, not a completed deliverable. Continue implementing.',
                goalId: currentGoal._id as mongoose.Types.ObjectId,
                tickNumber,
            });
            if (placeholderId) {
                try {
                    await ModelChatLlm.findByIdAndDelete(placeholderId);
                } catch {
                    /* ignore */
                }
            }
            await ModelAgentInstance.findByIdAndUpdate(id, {
                $set: {
                    brainStep: 'use_tool',
                    statusIsRunning: false,
                    updatedAtUtc: new Date(),
                },
            });
            return;
        }
    }

    currentGoal.status = 'completed';
    currentGoal.result = answer.slice(0, 8000);
    currentGoal.completedAtUtc = new Date();
    currentGoal.updatedAtUtc = new Date();
    await currentGoal.save();
    await writeChildResultIntoParentContext({
        agentRunId: id,
        userId: agent.userId,
        threadId: agent.threadId,
        completedGoal: currentGoal,
    });

    await ModelAgentMemory.create({
        agentInstanceId: id,
        userId: agent.userId,
        threadId: agent.threadId,
        key: `goal_${String(currentGoal._id)}_result`,
        content: currentGoal.result,
        memoryType: 'result',
        createdAtUtc: new Date(),
        updatedAtUtc: new Date(),
    });

    await writeUpdate({
        agentInstanceId: id,
        userId: agent.userId,
        threadId: agent.threadId,
        updateType: 'synthesize',
        message: isChildGoal
            ? `Synthesized sub-goal result for: ${currentGoal.title}`
            : `Synthesized final answer for: ${currentGoal.title}`,
        goalId: currentGoal._id as mongoose.Types.ObjectId,
        tickNumber,
        payload: {
            answerLength: answer.length,
            citationsCount: citations.length,
            outputFormat: goalExpansionDoc?.outputFormat || '',
            childGoal: isChildGoal,
        },
    });

    await writeUpdate({
        agentInstanceId: id,
        userId: agent.userId,
        threadId: agent.threadId,
        updateType: 'goal_completed',
        message: `Completed goal: ${currentGoal.title}`,
        goalId: currentGoal._id as mongoose.Types.ObjectId,
        tickNumber,
        payload: { result: currentGoal.result },
    });

    if (placeholderId) {
        // Do not tag agent_success here — finishIfDone → ensureAgentTerminalChatMessage
        // owns the single terminal success/fail message and dedupes any extras.
        await ModelChatLlm.findByIdAndUpdate(placeholderId, {
            $set: {
                content: answer.slice(0, 12000),
                tags: ['agent', 'finalize', agentRunTag(id)],
                aiModelProvider: llmConfig.provider || '',
                aiModelName: llmConfig.model || '',
                updatedAtUtc: new Date(),
            },
            $unset: { agentFinalArtifactV1: 1 },
        });

        await persistAgentFinalWithCitations({
            chatMessageId: placeholderId,
            agentInstanceId: id,
            userId: agent.userId,
            threadId: agent.threadId,
            goalId: currentGoal._id as mongoose.Types.ObjectId,
            researchBrief: briefMem?.content || '',
            confidence,
            citations,
        });
    }

    await writeAgentLog({
        agentInstanceId: id,
        userId: agent.userId,
        threadId: agent.threadId,
        action: 'synthesize',
        message: reason || (isChildGoal ? 'Synthesized sub-goal result' : 'Synthesized final answer'),
        tickNumber,
        payload: {
            answerLength: answer.length,
            citationsCount: citations.length,
            confidence,
            childGoal: isChildGoal,
        },
    });
};

/** Release the running lock after a successful tick (keeps status pending if more work). */
export const agentTickRelease = async (
    agentRunId: mongoose.Types.ObjectId | string
): Promise<void> => {
    const id = toId(agentRunId);
    await ModelAgentInstance.findByIdAndUpdate(id, {
        $set: {
            statusIsRunning: false,
            lastTickAtUtc: new Date(),
            updatedAtUtc: new Date(),
        },
    });
};

/** Mark run failed and ensure a terminal chat message. */
export const agentTickFail = async (
    agentRunId: mongoose.Types.ObjectId | string,
    err: unknown
): Promise<void> => {
    const agent = await ModelAgentInstance.findById(toId(agentRunId));
    if (!agent) return;

    const id = agent._id as mongoose.Types.ObjectId;
    const errMsg = err instanceof Error ? err.message : String(err);

    await ModelAgentInstance.findByIdAndUpdate(id, {
        $set: {
            status: 'failed',
            brainStep: 'done',
            statusIsRunning: false,
            errorReason: errMsg.slice(0, 1000),
            updatedAtUtc: new Date(),
        },
    });
    await writeUpdate({
        agentInstanceId: id,
        userId: agent.userId,
        threadId: agent.threadId,
        updateType: 'error',
        message: `Agent tick error: ${errMsg}`,
        tickNumber: agent.tickCount || 0,
    });
    await writeAgentLog({
        agentInstanceId: id,
        userId: agent.userId,
        threadId: agent.threadId,
        action: 'agent_error',
        message: errMsg,
        level: 'error',
        tickNumber: agent.tickCount || 0,
    });
    try {
        await ensureAgentTerminalChatMessage({
            agentInstanceId: id,
            userId: agent.userId,
            threadId: agent.threadId,
            outcome: 'failed',
            reason: errMsg,
        });
    } catch (ensureErr) {
        console.error('ensureAgentTerminalChatMessage failed:', ensureErr);
    }
};

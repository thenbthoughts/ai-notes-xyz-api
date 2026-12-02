import mongoose from 'mongoose';
import { createReactAgent } from '@langchain/langgraph/prebuilt';
import { GraphRecursionError } from '@langchain/langgraph';
import { AIMessage, BaseMessage } from '@langchain/core/messages';
import { LanguageModelLike } from '@langchain/core/language_models/base';
import { StructuredToolInterface } from '@langchain/core/tools';

import { ModelAgentGoal } from '../../../../../schema/schemaChatLlm/SchemaAgent/SchemaAgentGoal.schema';
import { ModelAgentInstance } from '../../../../../schema/schemaChatLlm/SchemaAgent/SchemaAgentInstance.schema';
import { ModelAgentMemory } from '../../../../../schema/schemaChatLlm/SchemaAgent/SchemaAgentMemory.schema';
import { ModelChatLlm } from '../../../../../schema/schemaChatLlm/SchemaChatLlm.schema';
import { getLlmConfig } from '../../chatUtils/chatLlmGetLlmConfig';
import { budgetLimitsFromAgentDoc } from '../agentStats/agentBudget';
import { agentRunTag, ensureAgentTerminalChatMessage } from '../agentUtils/ensureAgentTerminalChatMessage';
import { persistAgentFinalWithCitations } from '../agentWork/agentFinalPersist';
import { writeUpdate } from '../agentWork/agentWriteUpdate';
import { buildLangchainModel } from './buildLangchainModel';
import { buildLangchainTools, AgentToolHalt } from './buildLangchainTools';

export const LANGCHAIN_AGENT_SYSTEM_PROMPT = `You are the notes agent. Use tools to read the user's notes, tasks, life events, info vault, and memos, and to remember facts.
Use current_time when the user asks for the time or today's date. It returns UTC and the timezone saved on the user profile.
For files, conversions, or formats, write a Node or Python script, install what it needs, and run it with execute_script.
If you cannot produce the requested result, say so in plain language. Do not substitute a different file type.
Do not send private data anywhere except through these tools and the current model.`;

const STEP_LIMIT_FLOOR = 4;
const STEP_LIMIT_CAP = 16;

export type LangchainAgentRunResult = {
    finalText: string;
    toolNamesCalled: string[];
    stepLimitReached: boolean;
};

export const langchainStepLimit = (tickCount: number, maxIterations: number): number => {
    let remaining = maxIterations - (tickCount > 0 ? tickCount : 0);
    if (remaining < STEP_LIMIT_FLOOR) {
        remaining = STEP_LIMIT_FLOOR;
    }
    if (remaining > STEP_LIMIT_CAP) {
        return STEP_LIMIT_CAP;
    }
    return remaining;
};

const isRecursionLimitError = (err: unknown): boolean => {
    if (err instanceof GraphRecursionError) {
        return true;
    }
    if (!err || typeof err !== 'object') {
        return false;
    }
    const name = 'name' in err && typeof err.name === 'string' ? err.name : '';
    if (name === 'GraphRecursionError') {
        return true;
    }
    const message = err instanceof Error ? err.message : '';
    return message.toLowerCase().includes('recursion limit');
};

const textFromMessage = (message: BaseMessage): string => {
    const content = message.content;
    if (typeof content === 'string') {
        return content.trim();
    }
    if (!Array.isArray(content)) {
        return '';
    }
    const parts: string[] = [];
    for (const part of content) {
        if (typeof part === 'string') {
            parts.push(part);
            continue;
        }
        if (part && typeof part === 'object' && 'text' in part) {
            const text = (part as { text?: unknown }).text;
            if (typeof text === 'string') {
                parts.push(text);
            }
        }
    }
    return parts.join('\n').trim();
};

const toolCallsOf = (message: BaseMessage): Array<{ name?: string }> => {
    if (!('tool_calls' in message)) {
        return [];
    }
    const calls = (message as AIMessage).tool_calls;
    if (!Array.isArray(calls)) {
        return [];
    }
    return calls;
};

const readRunMessages = (
    messages: BaseMessage[]
): { finalText: string; toolNamesCalled: string[] } => {
    const toolNamesCalled: string[] = [];
    let finalText = '';
    for (const message of messages) {
        const messageType = typeof message.getType === 'function' ? message.getType() : '';
        if (messageType === 'tool' && 'name' in message && typeof message.name === 'string' && message.name) {
            toolNamesCalled.push(message.name);
        }
        if (messageType !== 'ai') {
            continue;
        }
        for (const call of toolCallsOf(message)) {
            if (call.name) {
                toolNamesCalled.push(call.name);
            }
        }
        const text = textFromMessage(message);
        if (text && toolCallsOf(message).length === 0) {
            finalText = text;
        }
    }
    if (!finalText) {
        finalText = 'I could not produce an answer.';
    }
    return { finalText, toolNamesCalled };
};

/**
 * One LangGraph tool-calling loop. The model only needs bindTools() and invoke().
 * No network and no database — callers pass the model and tools.
 */
export const runLangchainAgent = async (params: {
    model: LanguageModelLike;
    tools: StructuredToolInterface[];
    userText: string;
    stepLimit: number;
}): Promise<LangchainAgentRunResult> => {
    const agent = createReactAgent({
        llm: params.model,
        tools: params.tools,
        prompt: LANGCHAIN_AGENT_SYSTEM_PROMPT,
    });

    try {
        const result = await agent.invoke(
            {
                messages: [{ role: 'user', content: params.userText }],
            },
            { recursionLimit: params.stepLimit }
        );
        const messages = Array.isArray(result.messages) ? (result.messages as BaseMessage[]) : [];
        const read = readRunMessages(messages);
        return {
            finalText: read.finalText,
            toolNamesCalled: read.toolNamesCalled,
            stepLimitReached: false,
        };
    } catch (err) {
        if (isRecursionLimitError(err)) {
            return {
                finalText: 'Stopped: step limit reached before a final answer.',
                toolNamesCalled: [],
                stepLimitReached: true,
            };
        }
        throw err;
    }
};

type CitationRow = {
    source: string;
    id: string;
    title: string;
    summary: string;
};

const citationsFromMemories = (
    memories: Array<{ key: string; content: string }>
): CitationRow[] => {
    const out: CitationRow[] = [];
    const seen = new Set<string>();
    for (const memory of memories) {
        if (!/^citation_/i.test(memory.key)) {
            continue;
        }
        try {
            const parsed = JSON.parse(memory.content) as CitationRow;
            if (!parsed?.source || !parsed?.id) {
                continue;
            }
            const key = `${parsed.source}:${parsed.id}`;
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            out.push({
                source: String(parsed.source),
                id: String(parsed.id),
                title: String(parsed.title || '').slice(0, 200),
                summary: String(parsed.summary || '').slice(0, 400),
            });
        } catch {
            /* ignore malformed citation memory */
        }
    }
    return out.slice(0, 24);
};

const userTextForRun = async (
    agent: { parentMessageId: mongoose.Types.ObjectId; threadId: mongoose.Types.ObjectId },
    goals: Array<{ title: string; description?: string; status: string }>
): Promise<string> => {
    const parent = await ModelChatLlm.findById(agent.parentMessageId).select('type content').lean();
    let parentText = '';
    if (parent && parent.type === 'text' && typeof parent.content === 'string') {
        parentText = parent.content.trim();
    }
    const open = goals.filter((goal) => {
        return goal.status === 'pending' || goal.status === 'in_progress';
    });
    let userText = parentText;
    if (!userText && open[0]) {
        userText = `${open[0].title}\n${open[0].description || ''}`.trim();
    }
    if (!userText) {
        userText = 'Complete the user request.';
    }
    if (open.length > 1) {
        const titles = open.map((goal) => {
            return `- ${goal.title}`;
        }).join('\n');
        userText = `${userText}\n\nGoals:\n${titles}`;
    }
    return userText;
};

const markShellBlocked = async (
    id: mongoose.Types.ObjectId,
    agent: { userId: mongoose.Types.ObjectId; threadId: mongoose.Types.ObjectId; tickCount?: number }
): Promise<void> => {
    const reason = 'Shell/code execution is not enabled for this thread. Enable it in Thread Settings, then retry.';
    await ModelAgentInstance.findByIdAndUpdate(id, {
        $set: {
            status: 'failed',
            brainStep: 'done',
            statusIsRunning: false,
            errorReason: reason,
            updatedAtUtc: new Date(),
        },
    });
    await writeUpdate({
        agentInstanceId: id,
        userId: agent.userId,
        threadId: agent.threadId,
        updateType: 'error',
        message: reason,
        tickNumber: agent.tickCount || 0,
        payload: { consentRequired: true },
    });
    await ensureAgentTerminalChatMessage({
        agentInstanceId: id,
        userId: agent.userId,
        threadId: agent.threadId,
        outcome: 'failed',
        reason,
    });
};

/**
 * Load the thread model, user text, and tool context, run one LangChain loop,
 * then store one agent chat row and mark the instance success/done.
 */
export const runLangchainAgentForInstance = async (
    agentInstanceId: mongoose.Types.ObjectId | string
): Promise<void> => {
    const agent = await ModelAgentInstance.findById(agentInstanceId);
    if (!agent) {
        throw new Error(`Agent run not found: ${String(agentInstanceId)}`);
    }
    const id = agent._id as mongoose.Types.ObjectId;
    if (agent.status !== 'pending') {
        return;
    }

    const llmConfig = await getLlmConfig({ threadId: agent.threadId });
    if (!llmConfig) {
        throw new Error('No LLM config available for agent tick');
    }

    const goals = await ModelAgentGoal.find({ agentInstanceId: id }).sort({ orderIndex: 1, createdAtUtc: 1 });
    const openGoal = goals.find((goal) => {
        return goal.status === 'pending' || goal.status === 'in_progress';
    });
    if (!openGoal) {
        throw new Error('No current goal for agent tick');
    }

    const limits = budgetLimitsFromAgentDoc(agent);
    const stepLimit = langchainStepLimit(agent.tickCount || 0, limits.maxNumberOfIterations);
    const userText = await userTextForRun(agent, goals);
    const halt: AgentToolHalt = { reason: null };
    const tools = buildLangchainTools({ agentInstanceId: id, halt });
    const model = buildLangchainModel(llmConfig);

    await ModelAgentInstance.findByIdAndUpdate(id, {
        $set: { brainStep: 'use_tool', updatedAtUtc: new Date() },
    });
    await writeUpdate({
        agentInstanceId: id,
        userId: agent.userId,
        threadId: agent.threadId,
        updateType: 'status',
        message: 'LangChain agent running',
        tickNumber: agent.tickCount || 0,
        payload: { brainStep: 'use_tool', stepLimit },
    });

    let outcome: LangchainAgentRunResult;
    try {
        outcome = await runLangchainAgent({
            model,
            tools,
            userText,
            stepLimit,
        });
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message === 'agent_cancelled' || halt.reason === 'agent_cancelled') {
            return;
        }
        if (message === 'shell_consent_required' || halt.reason === 'shell_consent_required') {
            await markShellBlocked(id, agent);
            throw new Error('shell_consent_required');
        }
        throw err;
    }

    if (halt.reason === 'agent_cancelled') {
        return;
    }
    if (halt.reason === 'shell_consent_required') {
        await markShellBlocked(id, agent);
        throw new Error('shell_consent_required');
    }

    const finalText = outcome.finalText.slice(0, 12000);
    const chat = await ModelChatLlm.create({
        type: 'text',
        content: finalText,
        userId: agent.userId,
        threadId: agent.threadId,
        isAi: true,
        tags: ['agent', 'finalize', agentRunTag(id)],
        aiModelProvider: llmConfig.provider || '',
        aiModelName: llmConfig.model || '',
        createdAtUtc: new Date(),
        updatedAtUtc: new Date(),
    });

    const memories = await ModelAgentMemory.find({ agentInstanceId: id })
        .sort({ createdAtUtc: -1 })
        .limit(40)
        .select('key content')
        .lean();
    const citations = citationsFromMemories(
        memories.map((memory) => {
            return { key: memory.key, content: memory.content };
        })
    );
    let confidence: 'low' | 'medium' | 'high' = 'low';
    if (citations.length >= 3) {
        confidence = 'high';
    } else if (citations.length >= 1) {
        confidence = 'medium';
    }
    await persistAgentFinalWithCitations({
        chatMessageId: chat._id as mongoose.Types.ObjectId,
        agentInstanceId: id,
        userId: agent.userId,
        threadId: agent.threadId,
        goalId: openGoal._id as mongoose.Types.ObjectId,
        confidence,
        citations,
    });

    await writeUpdate({
        agentInstanceId: id,
        userId: agent.userId,
        threadId: agent.threadId,
        updateType: 'synthesize',
        message: outcome.stepLimitReached ? 'LangChain agent hit the step limit' : 'LangChain agent final answer',
        goalId: openGoal._id as mongoose.Types.ObjectId,
        tickNumber: agent.tickCount || 0,
        payload: {
            toolNamesCalled: outcome.toolNamesCalled,
            stepLimitReached: outcome.stepLimitReached,
            answerLength: finalText.length,
        },
    });

    const now = new Date();
    await ModelAgentGoal.updateMany(
        { agentInstanceId: id, status: { $in: ['pending', 'in_progress'] } },
        {
            $set: {
                status: 'completed',
                result: finalText.slice(0, 8000),
                completedAtUtc: now,
                updatedAtUtc: now,
            },
        }
    );

    await ModelAgentInstance.findByIdAndUpdate(id, {
        $set: {
            status: 'success',
            brainStep: 'done',
            statusIsRunning: false,
            summary: finalText.slice(0, 4000),
            updatedAtUtc: now,
        },
    });
};

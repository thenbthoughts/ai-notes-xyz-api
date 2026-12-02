import mongoose from 'mongoose';

import { ModelAgentUpdate } from '../../../../../schema/schemaChatLlm/SchemaAgent/SchemaAgentUpdate.schema';
import writeAgentLog from '../agentUtils/agentWriteLog';

const updateTypeToLogAction = (updateType: string, payload?: Record<string, unknown>): string => {
    if (updateType === 'tick') {
        const action = typeof payload?.action === 'string' ? payload.action : '';
        if (action === 'noop') {
            return 'noop';
        }
        return action ? 'llm_decision' : 'tick_end';
    }
    if (updateType === 'message') {
        return 'message_posted';
    }
    if (updateType === 'error') {
        return 'agent_error';
    }
    if (updateType === 'plan') {
        return 'plan';
    }
    if (updateType === 'plan_probe') {
        return 'plan_probe';
    }
    if (updateType === 'verify') {
        return 'verify';
    }
    if (updateType === 'synthesize') {
        return 'synthesize';
    }
    if (updateType === 'skills_loaded') {
        return 'skills_loaded';
    }
    if (updateType === 'workspace_list') {
        return 'workspace_list';
    }
    return updateType;
};

export const writeUpdate = async ({
    agentInstanceId,
    userId,
    threadId,
    updateType,
    message,
    payload,
    goalId,
    tickNumber,
    logLevel,
}: {
    agentInstanceId: mongoose.Types.ObjectId;
    userId: mongoose.Types.ObjectId;
    threadId: mongoose.Types.ObjectId;
    updateType: string;
    message: string;
    payload?: Record<string, unknown>;
    goalId?: mongoose.Types.ObjectId | null;
    tickNumber: number;
    logLevel?: 'info' | 'warn' | 'error' | 'debug';
}) => {
    await ModelAgentUpdate.create({
        agentInstanceId,
        userId,
        threadId,
        updateType,
        message,
        payload: payload || {},
        goalId: goalId || null,
        tickNumber,
        createdAtUtc: new Date(),
    });
    await writeAgentLog({
        agentInstanceId,
        userId,
        threadId,
        action: updateTypeToLogAction(updateType, payload),
        title: message.slice(0, 120),
        message,
        level: logLevel || (updateType === 'error' ? 'error' : 'info'),
        payload: { updateType, ...(payload || {}) },
        raw: payload || {},
        goalId: goalId || null,
        tickNumber,
    });
};

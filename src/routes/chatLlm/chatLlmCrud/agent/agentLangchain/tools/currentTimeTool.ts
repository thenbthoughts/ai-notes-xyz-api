import { DateTime } from 'luxon';

import { ModelUser } from '../../../../../../schema/schemaUser/SchemaUser.schema';
import { currentTimeSchema } from '../agentToolSchemas';
import { AgentToolDefinition } from '../agentToolTypes';
import { writeUpdate } from '../../agentWork/agentWriteUpdate';

export const currentTimeTool: AgentToolDefinition = {
    name: 'current_time',
    description:
        'Current time. Returns the current time in UTC and in the timezone saved on the user profile (Settings → Profile).',
    schema: currentTimeSchema,
    execute: async (ctx) => {
        const user = await ModelUser.findById(ctx.userId)
            .select('timeZoneRegion timeZoneUtcOffset')
            .lean();
        const region = typeof user?.timeZoneRegion === 'string' ? user.timeZoneRegion.trim() : '';
        const offsetMinutes = typeof user?.timeZoneUtcOffset === 'number' ? user.timeZoneUtcOffset : 0;

        const utc = DateTime.utc();
        let local = utc;
        let zoneLabel = 'UTC';
        if (region) {
            const zoned = utc.setZone(region);
            if (zoned.isValid) {
                local = zoned;
                zoneLabel = region;
            } else {
                local = utc.plus({ minutes: offsetMinutes });
                zoneLabel = `UTC offset ${offsetMinutes} minutes`;
            }
        } else if (offsetMinutes !== 0) {
            local = utc.plus({ minutes: offsetMinutes });
            zoneLabel = `UTC offset ${offsetMinutes} minutes`;
        }

        const clock = 'yyyy-MM-dd HH:mm:ss';
        const utcText = `${utc.toFormat(clock)} UTC`;
        const localText = `${local.toFormat(clock)} ${local.toFormat('ZZZZ')} (${zoneLabel})`;
        const resultSummary = `UTC: ${utcText}. Profile timezone: ${localText}.`;

        await writeUpdate({
            agentInstanceId: ctx.agentInstanceId,
            userId: ctx.userId,
            threadId: ctx.threadId,
            updateType: 'tool_result',
            message: resultSummary,
            goalId: ctx.currentGoal._id,
            tickNumber: ctx.tickNumber,
            payload: {
                utc: utc.toISO(),
                timeZone: zoneLabel,
                local: local.toISO(),
            },
        });

        return {
            success: true,
            action: 'current_time',
            resultSummary,
            payload: {
                utc: utc.toISO(),
                utcText,
                timeZone: zoneLabel,
                local: local.toISO(),
                localText,
            },
        };
    },
};

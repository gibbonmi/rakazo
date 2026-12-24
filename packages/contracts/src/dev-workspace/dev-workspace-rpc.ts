import { oc } from "@orpc/contract";
import * as z from "zod";
import { Id, ThinkingLevelSchema } from "../ids.js";
import {
  DevFeedbackSideSchema,
  DevPlanGrantSchema,
  DevPlanRevisionSchema,
  DevPlanStepSchema,
  DevProjectSchema,
  DevRecoveryActionSchema,
  DevTaskCandidateSchema,
  DevTaskCheckSchema,
  DevTaskDetailSchema,
  DevTaskFeedbackSchema,
  DevTaskSummarySchema,
  DevWorkspaceCapabilitiesSchema,
  DevWorkspaceReconciliationSchema,
  ProjectCheckCommandSchema,
  TaskPreferenceSchema,
} from "./dev-workspace.js";

const OperationKeySchema = z.string().trim().min(1).max(200);

/** A plan save was refused because that plan has since been replaced or approved. */
export const DEV_PLAN_CHANGED = "DEV_PLAN_CHANGED";

export const devWorkspaceRpc = {
  devWorkspace: {
    capabilities: oc.output(DevWorkspaceCapabilitiesSchema),
    projects: {
      list: oc
        .input(z.object({ includeArchived: z.boolean().optional() }).optional())
        .output(z.array(DevProjectSchema)),
      get: oc.input(z.object({ projectId: Id })).output(DevProjectSchema),
      create: oc
        .input(
          z.object({
            name: z.string().trim().min(1).max(120),
            repositoryKey: z.string().trim().min(1).max(200),
            defaultBaseRef: z.string().trim().min(1).max(160).optional(),
            checkCommands: z.array(ProjectCheckCommandSchema).max(24).optional(),
          }),
        )
        .output(DevProjectSchema),
      update: oc
        .input(
          z.object({
            projectId: Id,
            name: z.string().trim().min(1).max(120).optional(),
            defaultBaseRef: z.string().trim().min(1).max(160).optional(),
            checkCommands: z.array(ProjectCheckCommandSchema).max(24).optional(),
            requiredSkill: z.string().trim().min(1).max(120).nullable().optional(),
          }),
        )
        .output(DevProjectSchema),
      promotePreference: oc
        .input(
          z.object({
            projectId: Id,
            label: z.string().trim().min(1).max(120),
            value: z.string().trim().min(1).max(600),
            sourceTaskId: Id.optional(),
          }),
        )
        .output(DevProjectSchema),
      removePreference: oc
        .input(
          z.object({
            projectId: Id,
            preferenceId: z.string().trim().min(1).max(80),
          }),
        )
        .output(DevProjectSchema),
      archive: oc
        .input(z.object({ projectId: Id, archived: z.boolean().optional() }))
        .output(DevProjectSchema),
    },
    tasks: {
      list: oc
        .input(
          z
            .object({
              projectId: Id.optional(),
              botId: Id.optional(),
              includeArchived: z.boolean().optional(),
            })
            .optional(),
        )
        .output(z.array(DevTaskSummarySchema)),
      get: oc.input(z.object({ taskId: Id })).output(DevTaskDetailSchema),
      create: oc
        .input(
          z.object({
            projectId: Id,
            botId: Id,
            title: z.string().trim().min(1).max(160),
            baseRef: z.string().trim().min(1).max(160).optional(),
            modelProvider: z.string().trim().min(1).max(80).nullable().optional(),
            modelId: z.string().trim().min(1).max(160).nullable().optional(),
            thinkingLevel: ThinkingLevelSchema.nullable().optional(),
            taskPreferences: z.array(TaskPreferenceSchema).max(24).optional(),
            initialPrompt: z.string().trim().max(20_000).optional(),
            clientNonce: OperationKeySchema.optional(),
          }),
        )
        .output(DevTaskDetailSchema),
      update: oc
        .input(
          z.object({
            taskId: Id,
            title: z.string().trim().min(1).max(160).optional(),
            modelProvider: z.string().trim().min(1).max(80).nullable().optional(),
            modelId: z.string().trim().min(1).max(160).nullable().optional(),
            thinkingLevel: ThinkingLevelSchema.nullable().optional(),
            taskPreferences: z.array(TaskPreferenceSchema).max(24).optional(),
          }),
        )
        .output(DevTaskDetailSchema),
      archive: oc
        .input(z.object({ taskId: Id, archived: z.boolean().optional() }))
        .output(DevTaskSummarySchema),
    },
    plans: {
      save: oc
        .input(
          z.object({
            taskId: Id,
            summary: z.string().trim().min(1).max(4_000),
            planSteps: z.array(DevPlanStepSchema).min(1).max(40),
            writeScope: z.array(z.string().trim().min(1).max(240)).max(64),
            namedChecks: z.array(z.string().trim().min(1).max(80)).max(24),
            /** The plan this save replaces. Refused once a newer plan is in place. */
            expectedPlanVersion: z.number().int().positive().optional(),
            /** Whether that plan was approved when last seen. False is refused if it now is. */
            expectedPlanApproved: z.boolean().optional(),
            /** Names this save. Sent again, it answers with the plan it already made. */
            clientNonce: OperationKeySchema.optional(),
          }),
        )
        .output(DevPlanRevisionSchema),
      approve: oc
        .input(
          z.object({
            taskId: Id,
            planVersion: z.number().int().positive(),
            workspaceGeneration: z.number().int().positive(),
            operation: z.enum(["workspace.write", "workspace.check"]).default("workspace.write"),
            operationKey: OperationKeySchema,
          }),
        )
        .output(
          z.object({
            plan: DevPlanRevisionSchema,
            grant: DevPlanGrantSchema,
          }),
        ),
    },
    workspace: {
      reconcile: oc.input(z.object({ taskId: Id })).output(DevWorkspaceReconciliationSchema),
      recover: oc
        .input(
          z.object({
            taskId: Id,
            action: DevRecoveryActionSchema,
            operationKey: OperationKeySchema,
            /** The task version the person saw. Refused once the task has moved on. */
            expectedVersion: z.number().int().positive().optional(),
          }),
        )
        .output(DevTaskDetailSchema),
      applyEdit: oc
        .input(
          z.object({
            taskId: Id,
            planVersion: z.number().int().positive(),
            workspaceGeneration: z.number().int().positive(),
            operationKey: OperationKeySchema,
            path: z.string().trim().min(1).max(260),
            content: z.string().max(1_000_000).optional(),
            deleteFile: z.boolean().optional(),
            summary: z.string().trim().max(400).optional(),
          }),
        )
        .output(DevTaskCandidateSchema),
    },
    candidates: {
      list: oc.input(z.object({ taskId: Id })).output(z.array(DevTaskCandidateSchema)),
      exportPatch: oc.input(z.object({ taskId: Id, candidateId: Id.optional() })).output(
        z.object({
          filename: z.string(),
          candidateId: Id,
          baseCommit: z.string(),
          treeDigest: z.string(),
          patchText: z.string(),
        }),
      ),
      accept: oc
        .input(z.object({ taskId: Id, candidateId: Id, operationKey: OperationKeySchema }))
        .output(DevTaskDetailSchema),
      undoAccept: oc
        .input(
          z.object({
            taskId: Id,
            candidateId: Id,
            operationKey: OperationKeySchema,
            /** The change's `acceptedAt` the person saw. Refused once it was undone or accepted again. */
            expectedAcceptedAt: z.iso.datetime().nullable().optional(),
          }),
        )
        .output(
          DevTaskDetailSchema.extend({
            /** What this call did to the branch; null when it changed nothing. */
            undone: z.enum(["deleted", "already_gone"]).nullable(),
          }),
        ),
    },
    feedback: {
      submit: oc
        .input(
          z.object({
            taskId: Id,
            candidateId: Id,
            path: z.string().trim().min(1).max(260),
            side: DevFeedbackSideSchema,
            lineStart: z.number().int().positive(),
            lineEnd: z.number().int().positive(),
            selectedText: z.string().max(4_000),
            comment: z.string().trim().min(1).max(8_000),
            sendToThread: z.boolean().default(true),
            clientNonce: OperationKeySchema.optional(),
          }),
        )
        .output(DevTaskFeedbackSchema),
    },
    checks: {
      run: oc
        .input(
          z.object({
            taskId: Id,
            candidateId: Id,
            checkName: z.string().trim().min(1).max(80),
            operationKey: OperationKeySchema,
          }),
        )
        .output(DevTaskCheckSchema),
      list: oc
        .input(z.object({ taskId: Id, candidateId: Id.optional() }))
        .output(z.array(DevTaskCheckSchema)),
    },
  },
};

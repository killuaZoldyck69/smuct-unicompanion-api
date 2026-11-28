import { appCache } from "../../../lib/cache";
import { AppError } from "../../../utils/AppError";
import {
  createCourseNotificationsForRecipients,
  createHubNotifications,
} from "../../notification/notification.service";
import { assertNoNewCloudinaryAttachments } from "../hub-attachments";
import {
  assertActiveHub,
  dispatchHubNotification,
  invalidateHubCaches,
  verifyHubRole,
} from "../hub.service";
import {
  canRoleManageAssessment,
  isSubmissionGraded,
  resolveStudentSubmissionOutcome,
  validateAssessmentDateWindow,
} from "./assessments.domain";
import * as assessmentsRepository from "./assessments.repository";
import {
  BulkGradePayload,
  CreateAssessmentPayload,
  GradeSubmissionPayload,
  SubmitAssessmentPayload,
  UnsubmitAssessmentPayload,
  UpdateAssessmentPayload,
} from "./assessments.schema";

const ASSESSMENTS_CACHE_TTL_SECONDS = 45;

export const createAssessment = async (
  userId: string,
  hubId: string,
  data: CreateAssessmentPayload,
) => {
  await verifyHubRole(userId, hubId, ["TEACHER", "CR"]);
  const archivedMessage =
    "Archived Course Hubs are read-only and cannot create new coursework.";
  await assertActiveHub(hubId, archivedMessage);

  if (!validateAssessmentDateWindow(data.startDate, data.deadline)) {
    throw new AppError("Start date must be on or before the deadline.", 400);
  }

  assertNoNewCloudinaryAttachments(data.attachments);
  const assessment = await assessmentsRepository.createAssessment(
    userId,
    hubId,
    data,
    archivedMessage,
  );
  invalidateHubCaches(hubId);

  dispatchHubNotification(
    createHubNotifications(hubId, userId, {
      type: "ASSESSMENT",
      title: "New coursework posted",
      body: assessment.title,
      route: `/hub/${hubId}?tab=classwork&assessmentId=${assessment.id}&fromNotification=true`,
      dedupeKey: `assessment:${assessment.id}`,
    }),
    "hub.assessment_notification_failed",
    hubId,
  );
  return assessment;
};

export const getAssessments = async (
  userId: string,
  hubId: string,
  filters?: { type?: string; status?: string },
) => {
  const member = await verifyHubRole(userId, hubId, [
    "TEACHER",
    "CR",
    "STUDENT",
    "ADMIN",
  ]);
  const isTeacherOrAdmin =
    member.role === "TEACHER" || member.role === "ADMIN";
  const studentIdForFilter = isTeacherOrAdmin ? null : userId;

  if (studentIdForFilter === null) {
    const cacheKey = `hub:${hubId}:assessments:staff:type=${filters?.type || "ALL"}:status=${filters?.status || "ALL"}`;
    return appCache.getOrSet(
      cacheKey,
      () => assessmentsRepository.findAssessmentsByHubId(hubId, filters, null),
      ASSESSMENTS_CACHE_TTL_SECONDS,
    );
  }

  return assessmentsRepository.findAssessmentsByHubId(
    hubId,
    filters,
    studentIdForFilter,
  );
};

export const getAssessmentById = async (
  userId: string,
  hubId: string,
  assessmentId: string,
) => {
  const member = await verifyHubRole(userId, hubId, [
    "TEACHER",
    "CR",
    "STUDENT",
    "ADMIN",
  ]);

  const meta = await assessmentsRepository.findAssessmentMetaById(assessmentId);
  if (!meta || meta.hubId !== hubId) {
    throw new AppError("Assessment not found", 404);
  }

  const isTeacherOrAdmin =
    member.role === "TEACHER" || member.role === "ADMIN";
  const studentIdForFilter = isTeacherOrAdmin ? null : userId;

  const assessment = await assessmentsRepository.findAssessmentById(
    assessmentId,
    studentIdForFilter,
  );
  if (!assessment) throw new AppError("Assessment not found", 404);
  return assessment;
};

export const getAssessmentSubmissions = async (
  userId: string,
  hubId: string,
  assessmentId: string,
) => {
  await verifyHubRole(userId, hubId, ["TEACHER", "ADMIN"]);

  const meta = await assessmentsRepository.findAssessmentMetaById(assessmentId);
  if (!meta || meta.hubId !== hubId) {
    throw new AppError("Assessment not found", 404);
  }

  const cacheKey = `hub:${hubId}:assessments:${assessmentId}:submissions`;
  return appCache.getOrSet(
    cacheKey,
    () => assessmentsRepository.findAssessmentSubmissions(assessmentId),
    ASSESSMENTS_CACHE_TTL_SECONDS,
  );
};

export const submitAssessment = async (
  userId: string,
  hubId: string,
  assessmentId: string,
  payload: SubmitAssessmentPayload,
) => {
  await verifyHubRole(userId, hubId, ["STUDENT", "CR"]);
  await assertActiveHub(
    hubId,
    "Archived Course Hubs are read-only and do not accept submissions.",
  );

  const meta = await assessmentsRepository.findAssessmentMetaById(assessmentId);
  if (!meta || meta.hubId !== hubId) {
    throw new AppError("Assessment not found", 404);
  }

  const previousSubmission = await assessmentsRepository.findStudentSubmission(
    assessmentId,
    userId,
  );

  const outcome = resolveStudentSubmissionOutcome({
    assessmentStatus: meta.status,
    submissionType: meta.submissionType,
    deadline: new Date(meta.deadline),
    allowLateSubmission: meta.allowLateSubmission,
    previousSubmission,
    requestedStatus: payload.status,
  });

  if (!outcome.ok) {
    throw new AppError(outcome.message, 400);
  }

  if (outcome.status !== "HAND_SUBMISSION") {
    const hasSubmittedUrl = Boolean(payload.submittedUrl?.trim());
    const hasContent = Boolean(payload.content?.trim());
    const hasAttachments =
      Array.isArray(payload.attachments) && payload.attachments.length > 0;
    const hasLinks = Array.isArray(payload.links) && payload.links.length > 0;

    if (!hasSubmittedUrl && !hasContent && !hasAttachments && !hasLinks) {
      throw new AppError(
        "Please attach a file, link, or note before submitting.",
        400,
      );
    }
  }

  assertNoNewCloudinaryAttachments(
    payload.attachments,
    previousSubmission?.attachments as { url?: string }[] | null,
  );

  const submission = await assessmentsRepository.submitAssessmentAtomic(
    hubId,
    assessmentId,
    userId,
    payload,
  );
  invalidateHubCaches(hubId);
  return submission;
};

export const unsubmitAssessment = async (
  userId: string,
  hubId: string,
  assessmentId: string,
  payload?: UnsubmitAssessmentPayload,
) => {
  await verifyHubRole(userId, hubId, ["STUDENT", "CR"]);
  await assertActiveHub(
    hubId,
    "Archived Course Hubs are read-only and submissions cannot be modified.",
  );

  const meta = await assessmentsRepository.findAssessmentMetaById(assessmentId);
  if (!meta || meta.hubId !== hubId) {
    throw new AppError("Assessment not found", 404);
  }

  if (meta.status !== "PUBLISHED") {
    throw new AppError("This assessment is no longer open for changes.", 400);
  }
  if (meta.submissionType === "HAND") {
    throw new AppError("Only online coursework can be unsubmitted.", 400);
  }
  const isOverdue = Date.now() >= new Date(meta.deadline).getTime();
  if (isOverdue && !meta.allowLateSubmission) {
    throw new AppError(
      "Coursework can only be unsubmitted before its deadline.",
      400,
    );
  }

  const hasDraftUpdate =
    payload !== undefined &&
    (payload.attachments !== undefined ||
      payload.links !== undefined ||
      payload.submittedUrl !== undefined ||
      payload.content !== undefined);
  const hasClearOrDraftUpdate =
    Boolean(payload?.clearWork) || hasDraftUpdate;
  const allowedStatuses = hasClearOrDraftUpdate
    ? [
        "SUBMITTED",
        "LATE",
        "HAND_SUBMISSION",
        "LATE_HAND_SUBMISSION",
        "UNSUBMITTED",
      ]
    : ["SUBMITTED", "LATE", "HAND_SUBMISSION", "LATE_HAND_SUBMISSION"];

  const submission = await assessmentsRepository.findStudentSubmission(
    assessmentId,
    userId,
  );
  if (!submission || !allowedStatuses.includes(submission.status)) {
    throw new AppError(
      "No submitted coursework is available to unsubmit.",
      400,
    );
  }
  if (isSubmissionGraded(submission)) {
    throw new AppError("Graded coursework cannot be unsubmitted.", 400);
  }

  const updated = await assessmentsRepository.unsubmitAssessmentAtomic(
    hubId,
    assessmentId,
    userId,
    payload,
  );
  invalidateHubCaches(hubId);
  return updated;
};

export const gradeSubmission = async (
  userId: string,
  hubId: string,
  submissionId: string,
  data: GradeSubmissionPayload,
) => {
  await verifyHubRole(userId, hubId, ["TEACHER"]);
  await assertActiveHub(
    hubId,
    "Archived Course Hubs are read-only and grades cannot be modified.",
  );

  const submission = await assessmentsRepository.findSubmissionById(submissionId);

  if (!submission) {
    const targetAssessmentId = data.assessmentId;
    const targetStudentId = data.studentId || submissionId;
    if (!targetAssessmentId || !targetStudentId) {
      throw new AppError("Submission not found", 404);
    }

    const meta = await assessmentsRepository.findAssessmentMetaById(
      targetAssessmentId,
    );
    if (!meta || meta.hubId !== hubId) {
      throw new AppError("Assessment not found", 404);
    }

    const validStudentIds = await assessmentsRepository.findActiveHubStudentIds(
      hubId,
      [targetStudentId],
    );
    if (!validStudentIds.has(targetStudentId)) {
      throw new AppError(
        "Student is not an active student in this course hub",
        403,
      );
    }

    if (data.marks < 0) {
      throw new AppError("Marks cannot be negative", 400);
    }
    if (data.marks > meta.totalMarks) {
      throw new AppError(
        `Marks (${data.marks}) cannot exceed the maximum allowed marks (${meta.totalMarks})`,
        400,
      );
    }

    const { gradedSubmission, assessmentTitle, assessmentId } =
      await assessmentsRepository.gradeSubmissionAtomic(
        userId,
        hubId,
        submissionId,
        data,
      );
    invalidateHubCaches(hubId);

    dispatchHubNotification(
      createCourseNotificationsForRecipients(hubId, [
        {
          userId: targetStudentId,
          type: "GRADE",
          title: "Grade posted",
          body: `Your grade for ${assessmentTitle} is available.`,
          route: `/hub/${hubId}?tab=classwork&assessmentId=${assessmentId}&fromNotification=true`,
          dedupeKey: `assessment-grade:${gradedSubmission.id}:${gradedSubmission.updatedAt.toISOString()}`,
        },
      ]),
      "hub.grade_notification_failed",
      hubId,
    );
    return gradedSubmission;
  }

  if (submission.assessment.hubId !== hubId) {
    throw new AppError("Submission not found", 404);
  }

  if (data.marks < 0) {
    throw new AppError("Marks cannot be negative", 400);
  }
  if (data.marks > submission.assessment.totalMarks) {
    throw new AppError(
      `Marks (${data.marks}) cannot exceed the maximum allowed marks (${submission.assessment.totalMarks})`,
      400,
    );
  }

  const {
    gradedSubmission,
    gradeChanged,
    isNewGrade,
    studentId,
    assessmentId,
    assessmentTitle,
  } = await assessmentsRepository.gradeSubmissionAtomic(
    userId,
    hubId,
    submissionId,
    data,
  );
  invalidateHubCaches(hubId);

  if (gradeChanged) {
    dispatchHubNotification(
      createCourseNotificationsForRecipients(hubId, [
        {
          userId: studentId,
          type: "GRADE",
          title: isNewGrade ? "Grade posted" : "Grade updated",
          body: `Your grade for ${assessmentTitle} is available.`,
          route: `/hub/${hubId}?tab=classwork&assessmentId=${assessmentId}&fromNotification=true`,
          dedupeKey: `assessment-grade:${gradedSubmission.id}:${gradedSubmission.updatedAt.toISOString()}`,
        },
      ]),
      "hub.grade_notification_failed",
      hubId,
    );
  }
  return gradedSubmission;
};

export const bulkGrade = async (
  userId: string,
  hubId: string,
  assessmentId: string,
  grades: BulkGradePayload,
) => {
  await verifyHubRole(userId, hubId, ["TEACHER"]);
  await assertActiveHub(
    hubId,
    "Archived Course Hubs are read-only and grades cannot be modified.",
  );

  const meta = await assessmentsRepository.findAssessmentMetaById(assessmentId);
  if (!meta || meta.hubId !== hubId) {
    throw new AppError("Assessment not found", 404);
  }

  const uniqueStudentIds = new Set(grades.map((grade) => grade.studentId));
  if (uniqueStudentIds.size !== grades.length) {
    throw new AppError(
      "A student can only appear once in a bulk grade request",
      400,
    );
  }

  const activeHubStudentIds =
    await assessmentsRepository.findActiveHubStudentIds(hubId, [
      ...uniqueStudentIds,
    ]);
  const invalidStudentId = grades.find(
    (grade) => !activeHubStudentIds.has(grade.studentId),
  )?.studentId;
  if (invalidStudentId) {
    throw new AppError(
      `Student ${invalidStudentId} is not an active student in this course hub`,
      403,
    );
  }

  for (const grade of grades) {
    if (grade.marks < 0) {
      throw new AppError(
        `Marks for student ${grade.studentId} cannot be negative`,
        400,
      );
    }
    if (grade.marks > meta.totalMarks) {
      throw new AppError(
        `Marks for student ${grade.studentId} (${grade.marks}) exceed maximum marks (${meta.totalMarks})`,
        400,
      );
    }
  }

  const { assessmentTitle, previousSnapshots, savedGrades } =
    await assessmentsRepository.bulkUpsertGradesAtomic(
      hubId,
      assessmentId,
      userId,
      grades,
    );
  invalidateHubCaches(hubId);

  const previousByStudentAfterLock = new Map(
    previousSnapshots.map((submission) => [submission.studentId, submission]),
  );
  const changedAfterLock = new Set(
    grades
      .filter((grade) => {
        const previous = previousByStudentAfterLock.get(grade.studentId);
        if (!previous) return true;
        const feedbackAfterSave =
          grade.feedback === undefined ? previous.feedback : grade.feedback;
        return (
          previous.marks !== grade.marks ||
          (previous.feedback ?? null) !== (feedbackAfterSave ?? null)
        );
      })
      .map((grade) => grade.studentId),
  );

  const gradeNotifications = savedGrades
    .filter((submission) => changedAfterLock.has(submission.studentId))
    .map((submission) => {
      const previous = previousByStudentAfterLock.get(submission.studentId);
      return {
        userId: submission.studentId,
        type: "GRADE",
        title:
          !previous || previous.marks === null
            ? "Grade posted"
            : "Grade updated",
        body: `Your grade for ${assessmentTitle} is available.`,
        route: `/hub/${hubId}?tab=classwork&assessmentId=${meta.id}&fromNotification=true`,
        dedupeKey: `assessment-grade:${submission.id}:${submission.updatedAt.toISOString()}`,
      };
    });
  if (gradeNotifications.length > 0) {
    dispatchHubNotification(
      createCourseNotificationsForRecipients(hubId, gradeNotifications),
      "hub.bulk_grade_notification_failed",
      hubId,
    );
  }
  return savedGrades;
};

export const updateAssessment = async (
  userId: string,
  hubId: string,
  assessmentId: string,
  data: UpdateAssessmentPayload,
) => {
  const member = await verifyHubRole(userId, hubId, ["TEACHER", "CR"]);
  await assertActiveHub(
    hubId,
    "Archived Course Hubs are read-only and coursework cannot be edited.",
  );

  const meta = await assessmentsRepository.findAssessmentMetaById(assessmentId);
  if (!meta || meta.hubId !== hubId) {
    throw new AppError("Assessment not found", 404);
  }

  if (
    !canRoleManageAssessment({
      role: member.role,
      userId,
      creatorId: meta.creatorId,
    })
  ) {
    throw new AppError(
      "You do not have permission to edit another member's coursework.",
      403,
    );
  }

  const effectiveStart =
    data.startDate !== undefined ? data.startDate : meta.startDate;
  const effectiveDeadline =
    data.deadline !== undefined ? data.deadline : meta.deadline;
  if (!validateAssessmentDateWindow(effectiveStart, effectiveDeadline)) {
    throw new AppError("Start date must be on or before the deadline.", 400);
  }

  if (data.totalMarks !== undefined && data.totalMarks < meta.totalMarks) {
    const maxGradedMarks =
      await assessmentsRepository.findMaxGradedMarksForAssessment(
        assessmentId,
      );
    if (maxGradedMarks !== null && data.totalMarks < maxGradedMarks) {
      throw new AppError(
        `Total marks cannot be lowered below the highest existing grade (${maxGradedMarks}).`,
        400,
      );
    }
  }

  assertNoNewCloudinaryAttachments(
    data.attachments,
    meta.attachments as { url?: string }[] | null,
  );
  const updated = await assessmentsRepository.updateAssessmentAtomic(
    hubId,
    assessmentId,
    data,
  );
  invalidateHubCaches(hubId);
  return updated;
};

export const deleteAssessment = async (
  userId: string,
  hubId: string,
  assessmentId: string,
) => {
  const member = await verifyHubRole(userId, hubId, ["TEACHER", "CR"]);
  const archivedMessage =
    "Archived Course Hubs are read-only and coursework cannot be deleted.";
  await assertActiveHub(hubId, archivedMessage);

  const meta = await assessmentsRepository.findAssessmentMetaById(assessmentId);
  if (!meta || meta.hubId !== hubId) {
    throw new AppError("Assessment not found", 404);
  }

  if (
    !canRoleManageAssessment({
      role: member.role,
      userId,
      creatorId: meta.creatorId,
    })
  ) {
    throw new AppError(
      "You do not have permission to delete another member's coursework.",
      403,
    );
  }

  const deleted = await assessmentsRepository.deleteAssessment(
    hubId,
    assessmentId,
    archivedMessage,
  );
  invalidateHubCaches(hubId);
  return deleted;
};

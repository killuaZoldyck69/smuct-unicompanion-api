import { appCache } from "../../../lib/cache";
import { AppError } from "../../../utils/AppError";
import {
  createCourseNotificationsForRecipients,
  createHubNotifications,
} from "../../notification/notification.service";
import { assertNoNewCloudinaryAttachments } from "../hub-attachments";
import {
  dispatchHubNotification,
  invalidateHubCaches,
  verifyHubRole,
} from "../hub.service";
import { validateAssessmentDateWindow } from "./assessments.domain";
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
  if (member.role === "ADMIN") {
    const exists = await assessmentsRepository.hubExists(hubId);
    if (!exists) {
      throw new AppError("Course Hub not found", 404);
    }
  }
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

  const {
    assessmentTitle,
    assessmentId: lockedAssessmentId,
    previousSnapshots,
    savedGrades,
  } = await assessmentsRepository.bulkUpsertGradesAtomic(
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
        route: `/hub/${hubId}?tab=classwork&assessmentId=${lockedAssessmentId}&fromNotification=true`,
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
  await verifyHubRole(userId, hubId, ["TEACHER", "CR"]);

  const updated = await assessmentsRepository.updateAssessmentAtomic(
    userId,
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
  await verifyHubRole(userId, hubId, ["TEACHER", "CR"]);
  const archivedMessage =
    "Archived Course Hubs are read-only and coursework cannot be deleted.";

  const deleted = await assessmentsRepository.deleteAssessment(
    userId,
    hubId,
    assessmentId,
    archivedMessage,
  );
  invalidateHubCaches(hubId);
  return deleted;
};

import { Request, Response } from "express";
import { catchAsync } from "../../../utils/catchAsync";
import * as assessmentService from "./assessments.service";

export const createAssessment = catchAsync(
  async (req: Request, res: Response) => {
    const data = await assessmentService.createAssessment(
      req.user.id,
      req.params.id as string,
      req.body,
    );
    res
      .status(201)
      .json({ success: true, message: "Assessment created", data });
  },
);

export const getAssessments = catchAsync(
  async (req: Request, res: Response) => {
    const filters = {
      type: req.query.type as string | undefined,
      status: req.query.status as string | undefined,
    };
    const data = await assessmentService.getAssessments(
      req.user.id,
      req.params.id as string,
      filters,
    );
    res.setHeader("Cache-Control", "private, no-store");
    res.status(200).json({ success: true, data });
  },
);

export const getAssessmentById = catchAsync(
  async (req: Request, res: Response) => {
    const data = await assessmentService.getAssessmentById(
      req.user.id,
      req.params.id as string,
      req.params.assessmentId as string,
    );
    res.setHeader("Cache-Control", "private, no-store");
    res.status(200).json({ success: true, data });
  },
);

export const submitAssessment = catchAsync(
  async (req: Request, res: Response) => {
    const data = await assessmentService.submitAssessment(
      req.user.id,
      req.params.id as string,
      req.params.assessmentId as string,
      req.body,
    );
    res
      .status(200)
      .json({ success: true, message: "Assignment submitted", data });
  },
);

export const unsubmitAssessment = catchAsync(
  async (req: Request, res: Response) => {
    const data = await assessmentService.unsubmitAssessment(
      req.user.id,
      req.params.id as string,
      req.params.assessmentId as string,
      req.body,
    );
    res
      .status(200)
      .json({ success: true, message: "Coursework unsubmitted", data });
  },
);

export const gradeSubmission = catchAsync(
  async (req: Request, res: Response) => {
    const data = await assessmentService.gradeSubmission(
      req.user.id,
      req.params.id as string,
      req.params.submissionId as string,
      req.body,
    );
    res.status(200).json({ success: true, message: "Submission graded", data });
  },
);

export const getAssessmentSubmissions = catchAsync(
  async (req: Request, res: Response) => {
    const data = await assessmentService.getAssessmentSubmissions(
      req.user.id,
      req.params.id as string,
      req.params.assessmentId as string,
    );
    res.setHeader("Cache-Control", "private, no-store");
    res.status(200).json({ success: true, data });
  },
);

export const bulkGrade = catchAsync(async (req: Request, res: Response) => {
  const data = await assessmentService.bulkGrade(
    req.user.id,
    req.params.id as string,
    req.params.assessmentId as string,
    req.body,
  );
  res
    .status(200)
    .json({ success: true, message: "Bulk grading complete", data });
});

export const updateAssessment = catchAsync(
  async (req: Request, res: Response) => {
    const data = await assessmentService.updateAssessment(
      req.user.id,
      req.params.id as string,
      req.params.assessmentId as string,
      req.body,
    );
    res
      .status(200)
      .json({ success: true, message: "Assessment updated", data });
  },
);

export const deleteAssessment = catchAsync(
  async (req: Request, res: Response) => {
    await assessmentService.deleteAssessment(
      req.user.id,
      req.params.id as string,
      req.params.assessmentId as string,
    );
    res
      .status(200)
      .json({ success: true, message: "Assessment deleted" });
  },
);

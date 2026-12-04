import { Request, Response } from "express";
import * as teacherService from "./teacher.service";
import * as userService from "../user/user.service";
import { MulterFile } from "../upload/upload.service";
import { catchAsync } from "../../utils/catchAsync";
import { AppError } from "../../utils/AppError";

export const registerTeacher = catchAsync(
  async (req: Request, res: Response) => {
    // Defense-in-depth: Enforce that only authenticated administrators can invoke this action
    if (!req.user || req.user.role !== "ADMIN") {
      throw new AppError(
        "Forbidden. Only an administrator can register faculty accounts.",
        403,
      );
    }

    const result = await teacherService.registerTeacherService(req.body);

    const formattedData = {
      id: result.user.id,
      teacherId: result.profile.teacherId,
      name: result.user.name,
      email: result.user.email,
      role: result.user.role,
      designation: result.profile.designation,
      department: result.profile.department,
      faculty: result.profile.faculty,
      welcomeEmailSent: result.welcomeEmailSent,
      ...(result.temporaryPasswordFallback
        ? { temporaryPasswordFallback: result.temporaryPasswordFallback }
        : {}),
    };

    res.setHeader("Cache-Control", "no-store");
    res.status(201).json({
      success: true,
      message: result.welcomeEmailSent
        ? "Teacher registered successfully by Administrator."
        : "Teacher registered successfully, but the welcome email could not be delivered.",
      data: formattedData,
    });
  },
);

export interface FormattableTeacherUser {
  id: string;
  name: string;
  email: string;
  image?: string | null;
  phoneNumber?: string | null;
  bloodGroup?: string | null;
  role: string;
  teacherProfile?: ({ id?: string } & Record<string, unknown>) | null;
}

export interface FormattedTeacherProfile extends Record<string, unknown> {
  id: string;
  name: string;
  email: string;
  image?: string | null;
  phoneNumber?: string | null;
  bloodGroup?: string | null;
  role: string;
}

export function formatTeacherProfile(
  userProfile: FormattableTeacherUser,
): FormattedTeacherProfile {
  const rawProfile: Record<string, unknown> = userProfile.teacherProfile ?? {};
  const { id: _profileId, ...restProfile } = rawProfile;
  return {
    ...restProfile,
    id: userProfile.id,
    name: userProfile.name,
    email: userProfile.email,
    image: userProfile.image,
    phoneNumber: userProfile.phoneNumber,
    bloodGroup: userProfile.bloodGroup,
    role: userProfile.role,
  };
}

export const getTeacherProfile = catchAsync(
  async (req: Request, res: Response) => {
    const userId = req.user.id;
    const userProfile = await teacherService.getTeacherProfileByUserId(userId);

    if (!userProfile || !userProfile.teacherProfile) {
      throw new AppError("Teacher profile not found.", 404);
    }

    res.status(200).json({
      success: true,
      message: "Teacher profile retrieved successfully.",
      data: formatTeacherProfile(userProfile),
    });
  },
);

export const updateTeacherProfileImage = catchAsync(
  async (req: Request, res: Response) => {
    const userId = req.user.id;
    const file = req.file as unknown as MulterFile | undefined;
    const base64 = req.body?.image as string | undefined;
    const imageUrl = req.body?.imageUrl as string | undefined;

    const result = await userService.updateUserProfileImageService(
      userId,
      file,
      base64,
      imageUrl,
    );

    res.status(200).json({
      success: true,
      message: "Teacher profile image updated successfully.",
      data: result.user,
    });
  },
);

export const updateProfile = catchAsync(async (req: Request, res: Response) => {
  const userId = req.user.id;
  const updatedProfile = await teacherService.updateTeacherProfileData(
    userId,
    req.body,
  );

  if (!updatedProfile) {
    throw new AppError("Failed to retrieve updated profile.", 500);
  }

  res.status(200).json({
    success: true,
    message: "Teacher profile updated successfully.",
    data: formatTeacherProfile(updatedProfile),
  });
});

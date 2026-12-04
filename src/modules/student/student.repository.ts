import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { OnboardStudentPayload } from "./student.schema";

export const findStudentProfileByUserId = (userId: string) => {
  return prisma.studentProfile.findUnique({
    where: { userId },
  });
};

export const findStudentProfileByStudentId = (studentId: string) => {
  return prisma.studentProfile.findUnique({
    where: { studentId: studentId.trim() },
    select: { id: true, userId: true, studentId: true },
  });
};

export const createStudentProfileWithRole = (
  userId: string,
  data: OnboardStudentPayload,
) => {
  return prisma.$transaction(async (tx) => {
    const userUpdateData: Prisma.UserUpdateInput = { role: "STUDENT" };
    if (data.phoneNumber !== undefined) {
      userUpdateData.phoneNumber = data.phoneNumber?.trim() || "";
    }
    if (data.bloodGroup !== undefined) {
      userUpdateData.bloodGroup = data.bloodGroup || null;
    }

    await tx.user.update({
      where: { id: userId },
      data: userUpdateData,
    });

    return tx.studentProfile.create({
      data: {
        userId,
        studentId: data.studentId,
        faculty: data.faculty,
        department: data.department,
        program: data.program,
        batch: data.batch,
        currentSemester: data.currentSemester,
        section: data.section,
        currentTerm: data.currentTerm,
        isCR: false,
      },
    });
  });
};

export const updateStudentUserImage = (
  userId: string,
  imageUrl: string,
) => {
  return prisma.user.update({
    where: { id: userId },
    data: { image: imageUrl },
    select: { id: true, name: true, image: true },
  });
};

export const findStudentUserById = (
  userId: string,
  db: Prisma.TransactionClient | typeof prisma = prisma,
) => {
  return db.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      email: true,
      image: true,
      phoneNumber: true,
      bloodGroup: true,
      role: true,
      studentProfile: {
        select: {
          studentId: true,
          faculty: true,
          department: true,
          program: true,
          batch: true,
          currentSemester: true,
          section: true,
          currentTerm: true,
          isCR: true,
          skills: true,
          linkedInUrl: true,
          personalWebsiteUrl: true,
        },
      },
    },
  });
};

export const updateStudentUserAndProfile = (
  userId: string,
  userUpdateData: Prisma.UserUpdateInput,
  profileUpdateData: Prisma.StudentProfileUpdateInput,
) => {
  return prisma.$transaction(async (tx) => {
    if (Object.keys(userUpdateData).length > 0) {
      await tx.user.update({
        where: { id: userId },
        data: userUpdateData,
      });
    }

    if (Object.keys(profileUpdateData).length > 0) {
      await tx.studentProfile.update({
        where: { userId },
        data: profileUpdateData,
      });
    }

    return findStudentUserById(userId, tx);
  });
};

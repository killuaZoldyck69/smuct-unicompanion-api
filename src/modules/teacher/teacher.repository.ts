import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../lib/prisma";

export interface CreateTeacherProfileInput {
  userId: string;
  teacherId: string;
  designation: string;
  department: string;
  faculty: string;
  officeRoom?: string;
  advisoryBatch?: number | null;
  dayOff?: string | null;
  consultationSlots?: Prisma.NullableJsonNullValueInput | Prisma.InputJsonValue;
  expertiseFields?: string[];
  academicQualifications?: Prisma.NullableJsonNullValueInput | Prisma.InputJsonValue;
  linkedInUrl?: string | null;
  personalWebsiteUrl?: string | null;
}

export const findUserByEmail = (email: string) => {
  return prisma.user.findFirst({
    where: {
      email: {
        equals: email,
        mode: "insensitive",
      },
    },
    select: { id: true },
  });
};

export const findTeacherProfileByTeacherId = (teacherId: string) => {
  return prisma.teacherProfile.findUnique({
    where: { teacherId },
    select: { id: true },
  });
};

export const createTeacherProfileTransaction = (
  userId: string,
  profileData: CreateTeacherProfileInput,
) => {
  return prisma.$transaction(async (tx) => {
    await tx.session.deleteMany({
      where: { userId },
    });

    const user = await tx.user.update({
      where: { id: userId },
      data: { emailVerified: true, role: "TEACHER" },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
      },
    });

    const profile = await tx.teacherProfile.create({
      data: profileData,
    });

    return { user, profile };
  });
};

export const deleteUserById = (userId: string) => {
  return prisma.user.delete({
    where: { id: userId },
  });
};

export const findTeacherUserById = (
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
      isRestricted: true,
      teacherProfile: {
        select: {
          id: true,
          teacherId: true,
          designation: true,
          administrativeRole: true,
          department: true,
          faculty: true,
          officeRoom: true,
          advisoryBatch: true,
          dayOff: true,
          consultationSlots: true,
          expertiseFields: true,
          academicQualifications: true,
          linkedInUrl: true,
          personalWebsiteUrl: true,
        },
      },
    },
  });
};

export const updateTeacherUserAndProfile = (
  userId: string,
  userUpdateData: Prisma.UserUpdateInput,
  profileUpdateData: Prisma.TeacherProfileUpdateInput,
) => {
  return prisma.$transaction(async (tx) => {
    if (Object.keys(userUpdateData).length > 0) {
      await tx.user.update({
        where: { id: userId },
        data: userUpdateData,
      });
    }

    if (Object.keys(profileUpdateData).length > 0) {
      await tx.teacherProfile.update({
        where: { userId },
        data: profileUpdateData,
      });
    }

    return findTeacherUserById(userId, tx);
  });
};

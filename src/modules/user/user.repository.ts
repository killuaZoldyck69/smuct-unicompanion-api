import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../lib/prisma";

export const findUsersWithProfiles = (
  where: Prisma.UserWhereInput,
  skip: number,
  take: number,
) => {
  return prisma.user.findMany({
    where,
    skip,
    take,
    select: {
      id: true,
      name: true,
      email: true,
      emailVerified: true,
      image: true,
      role: true,
      phoneNumber: true,
      bloodGroup: true,
      isRestricted: true,
      createdAt: true,
      studentProfile: {
        select: {
          id: true,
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
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
};

export const countUsers = (where: Prisma.UserWhereInput) => {
  return prisma.user.count({ where });
};

export const findUserById = (id: string) => {
  return prisma.user.findUnique({
    where: { id },
    select: {
      id: true,
      role: true,
      image: true,
      isRestricted: true,
    },
  });
};

export const findUserWithStudentProfile = (id: string) => {
  return prisma.user.findUnique({
    where: { id },
    select: {
      id: true,
      role: true,
      studentProfile: {
        select: {
          id: true,
        },
      },
    },
  });
};

export const findUserWithTeacherProfile = (id: string) => {
  return prisma.user.findUnique({
    where: { id },
    select: {
      id: true,
      role: true,
      teacherProfile: {
        select: {
          id: true,
        },
      },
    },
  });
};

export const updateStudentProfileByUserId = (
  userId: string,
  data: Prisma.StudentProfileUpdateInput,
) => {
  return prisma.studentProfile.update({
    where: { userId },
    data,
  });
};

export const updateTeacherProfileByUserId = (
  userId: string,
  data: Prisma.TeacherProfileUpdateInput,
) => {
  return prisma.teacherProfile.update({
    where: { userId },
    data,
  });
};

export const updateUserImageById = (id: string, image: string) => {
  return prisma.user.update({
    where: { id },
    data: { image },
    select: {
      id: true,
      name: true,
      email: true,
      image: true,
      role: true,
    },
  });
};

export const updateGoogleDriveConnectionStatus = async (
  userId: string,
  isConnected: boolean,
  email?: string | null,
): Promise<{ isConnected: boolean; email: string | null; changed: boolean }> => {
  const existing = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      googleDriveConnected: true,
      googleDriveEmail: true,
      googleDriveRefreshTokenEnc: true,
    },
  });
  if (!existing) {
    return { isConnected: false, email: null, changed: false };
  }

  // Derive connection truth from the server-stored OAuth refresh token;
  // never clear googleDriveRefreshTokenEnc or spoof true without a token.
  if (!existing.googleDriveRefreshTokenEnc) {
    if (existing.googleDriveConnected || existing.googleDriveEmail !== null) {
      await prisma.user.updateMany({
        where: { id: userId },
        data: {
          googleDriveConnected: false,
          googleDriveEmail: null,
          googleDriveName: null,
          googleDriveAvatarUrl: null,
        },
      });
      return { isConnected: false, email: null, changed: true };
    }
    return { isConnected: false, email: null, changed: false };
  }

  const nextEmail = isConnected
    ? (email ?? existing.googleDriveEmail ?? null)
    : existing.googleDriveEmail ?? null;
  const nextConnected = existing.googleDriveConnected || isConnected;
  const changed =
    existing.googleDriveConnected !== nextConnected ||
    existing.googleDriveEmail !== nextEmail;

  if (changed) {
    await prisma.user.updateMany({
      where: { id: userId },
      data: {
        googleDriveConnected: nextConnected,
        googleDriveEmail: nextEmail,
      },
    });
  }

  return {
    isConnected: nextConnected,
    email: nextEmail,
    changed,
  };
};

export const setUserRestrictedWithSessionRevocation = (
  id: string,
  isRestricted: boolean,
) => {
  return prisma.$transaction(async (tx) => {
    const target = await tx.user.findUnique({
      where: { id },
      select: { id: true, role: true },
    });

    if (!target) {
      return { status: "NOT_FOUND" as const };
    }

    if (target.role === "ADMIN") {
      return { status: "ADMIN_FORBIDDEN" as const };
    }

    const updatedUser = await tx.user.update({
      where: { id },
      data: { isRestricted },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        isRestricted: true,
      },
    });

    if (isRestricted) {
      await tx.session.deleteMany({
        where: { userId: id },
      });
    }

    return { status: "UPDATED" as const, user: updatedUser };
  });
};

export const executeSelfAccountDeletionTx = async (
  userId: string,
  buildGuards: (user: {
    email: string;
    role: string;
    isRestricted: boolean;
    image: string;
    studentId?: string | null;
  }) => Array<{
    identifierHash: string;
    identifierType: "EMAIL" | "STUDENT_ID";
    computeState: (existingCount: number) => {
      deletionCount: number;
      lastDeletedAt: Date;
      blockedUntil: Date | null;
      isPermanentlyBlocked: boolean;
    };
  }>,
  assertAllowed: (context: {
    user: {
      id: string;
      email: string;
      role: string;
      isRestricted: boolean;
      image: string;
      studentProfile: { studentId: string } | null;
    } | null;
    otherActiveAdminCount: number;
  }) => void,
) => {
  return await prisma.$transaction(async (tx) => {
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        role: true,
        isRestricted: true,
        image: true,
        googleDriveRefreshTokenEnc: true,
        studentProfile: {
          select: { studentId: true },
        },
      },
    });

    let otherActiveAdminCount = 0;
    if (user?.role === "ADMIN") {
      // Serialize concurrent admin self-deletions under PostgreSQL READ COMMITTED.
      const lockedAdmins = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "user"
        WHERE role = 'ADMIN' AND "isRestricted" = false
        FOR UPDATE
      `;
      otherActiveAdminCount = lockedAdmins.filter(
        (row) => row.id !== userId,
      ).length;
    }

    assertAllowed({ user, otherActiveAdminCount });
    if (!user) {
      throw new Error("Account missing after validation.");
    }

    const guards = buildGuards({
      email: user.email,
      role: user.role,
      isRestricted: user.isRestricted,
      image: user.image,
      studentId: user.studentProfile?.studentId ?? null,
    });

    let maxPermanent = false;
    for (const guardSpec of guards) {
      const existingGuard = await tx.accountDeletionGuard.findUnique({
        where: { identifierHash: guardSpec.identifierHash },
        select: { deletionCount: true },
      });
      const nextState = guardSpec.computeState(existingGuard?.deletionCount ?? 0);
      if (nextState.isPermanentlyBlocked) maxPermanent = true;

      await tx.accountDeletionGuard.upsert({
        where: { identifierHash: guardSpec.identifierHash },
        create: {
          identifierHash: guardSpec.identifierHash,
          identifierType: guardSpec.identifierType,
          ...nextState,
        },
        update: nextState,
      });
    }

    await tx.submission.updateMany({
      where: { gradedById: userId },
      data: { gradedById: null },
    });

    await tx.user.delete({
      where: { id: userId },
    });

    return {
      deletedUserId: userId,
      previousImage: user.image,
      previousDriveRefreshTokenEnc: user.googleDriveRefreshTokenEnc,
      isPermanentlyBlocked: maxPermanent,
    };
  });
};

export const findUserUgcTermsById = async (userId: string) => {
  return await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      ugcTermsAcceptedAt: true,
    },
  });
};

export const acceptUserUgcTermsById = async (userId: string) => {
  await prisma.user.updateMany({
    where: {
      id: userId,
      ugcTermsAcceptedAt: null,
    },
    data: {
      ugcTermsAcceptedAt: new Date(),
    },
  });

  return await findUserUgcTermsById(userId);
};

export const findCredentialPasswordHashByUserId = async (userId: string) => {
  return await prisma.account.findFirst({
    where: {
      userId,
      providerId: "credential",
    },
    select: {
      password: true,
    },
  });
};

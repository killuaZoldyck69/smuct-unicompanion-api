import { prisma } from "../../lib/prisma";

export const getUserDriveCredentials = (userId: string) => {
  return prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      isRestricted: true,
      googleDriveConnected: true,
      googleDriveEmail: true,
      googleDriveName: true,
      googleDriveAvatarUrl: true,
      googleDriveRefreshTokenEnc: true,
    },
  });
};

export const saveUserDriveConnection = (
  userId: string,
  data: {
    email: string | null;
    name: string | null;
    avatarUrl: string | null;
    encryptedRefreshToken: string;
  },
) => {
  return prisma.user.update({
    where: { id: userId },
    data: {
      googleDriveConnected: true,
      googleDriveEmail: data.email,
      googleDriveName: data.name,
      googleDriveAvatarUrl: data.avatarUrl,
      googleDriveRefreshTokenEnc: data.encryptedRefreshToken,
    },
    select: {
      id: true,
      googleDriveConnected: true,
      googleDriveEmail: true,
      googleDriveName: true,
      googleDriveAvatarUrl: true,
    },
  });
};

export const clearUserDriveConnection = async (userId: string) => {
  await prisma.user.updateMany({
    where: { id: userId },
    data: {
      googleDriveConnected: false,
      googleDriveEmail: null,
      googleDriveName: null,
      googleDriveAvatarUrl: null,
      googleDriveRefreshTokenEnc: null,
    },
  });
};

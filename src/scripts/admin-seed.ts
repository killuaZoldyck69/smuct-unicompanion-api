import { auth } from "../lib/auth";
import { prisma } from "../lib/prisma";
import {
  markPendingTeacherRegistration,
  unmarkPendingTeacherRegistration,
} from "../services/auth-email.service";

async function seedFirstAdmin() {
  console.log("🌱 Starting SMUCT UniCompanion Admin Seeding Process...");

  const rawEmail = process.env.SEED_ADMIN_EMAIL;
  const adminEmail = rawEmail?.trim().toLowerCase();
  const adminPassword = process.env.SEED_ADMIN_PASSWORD;
  const adminName = (process.env.SEED_ADMIN_NAME || "System Administrator").trim();

  if (!adminEmail || !adminPassword) {
    throw new Error(
      "Missing required environment variables: SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD must be provided.",
    );
  }

  if (adminPassword.length < 8) {
    throw new Error("SEED_ADMIN_PASSWORD must be at least 8 characters long.");
  }

  try {
    const existingUser = await prisma.user.findFirst({
      where: {
        email: { equals: adminEmail, mode: "insensitive" },
      },
    });

    if (existingUser) {
      console.log(`⚠️ User with email ${adminEmail} already exists! Skipping.`);
      return;
    }

    markPendingTeacherRegistration(adminEmail);
    let newAdmin: Awaited<ReturnType<typeof auth.api.signUpEmail>>;
    try {
      newAdmin = await auth.api.signUpEmail({
        body: {
          email: adminEmail,
          password: adminPassword,
          name: adminName,
        },
      });
    } finally {
      unmarkPendingTeacherRegistration(adminEmail);
    }

    await prisma.user.update({
      where: { id: newAdmin.user.id },
      data: { role: "ADMIN", emailVerified: true },
    });

    console.log("✅ Successfully created the first Admin account!");
    console.log(`📧 Email: ${newAdmin.user.email}`);
    console.log(`🔑 Role: ADMIN`);
  } catch (error) {
    console.error("❌ Failed to seed admin:", error);
  } finally {
    await prisma.$disconnect();
  }
}

seedFirstAdmin();

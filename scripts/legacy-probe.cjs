/* Probe: legacy-JWT authentication against a live next dev server. */
const { PrismaClient } = require("@prisma/client");
const { SignJWT } = require("jose");
const fs = require("fs");
const prisma = new PrismaClient({ datasources: { db: { url: "postgresql://postgres:postgres@127.0.0.1:5433/nixify?connection_limit=1&pgbouncer=true&pool_timeout=30" } } });
(async () => {
  const lines = [];
  const user = await prisma.user.create({
    data: { email: "legacy-probe@test.com", passwordHash: "x", emailVerified: true, lastActiveAt: new Date() },
  });
  lines.push("created user id=" + user.id + " sessionVersion=" + user.sessionVersion);
  const secret = new TextEncoder().encode(process.env.JWT_SECRET ?? "ci-test-secret-32-bytes-hex-placeholder");
  const token = await new SignJWT({ sub: user.id.toString(), email: user.email, emailVerified: true, sessionVersion: user.sessionVersion })
    .setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("1h").sign(secret);
  const res = await fetch("http://localhost:3000/api/profile/me", { headers: { Cookie: "mg_session=" + token } });
  lines.push("GET /api/profile/me status=" + res.status + " body=" + JSON.stringify(await res.json()).slice(0, 300));
  await prisma.user.delete({ where: { id: user.id } });
  await prisma.$disconnect();
  fs.writeFileSync("/tmp/legacy-probe2.txt", lines.join("\n"));
})().catch((e) => { fs.writeFileSync("/tmp/legacy-probe2.txt", "FAIL " + e.message); });

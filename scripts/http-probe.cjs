const { PrismaClient } = require("@prisma/client");
const { SignJWT } = require("jose");
const fs = require("fs");
const prisma = new PrismaClient({ datasources: { db: { url: "postgresql://postgres:postgres@127.0.0.1:5433/nixify?connection_limit=1&pgbouncer=true&pool_timeout=30" } } });
(async () => {
  const lines = [];
  const user = await prisma.user.create({
    data: { email: "http-probe-free@test.com", passwordHash: "x", emailVerified: true, plan: "FREE", lastActiveAt: new Date() },
  });
  const secret = new TextEncoder().encode(process.env.JWT_SECRET ?? "ci-test-secret-32-bytes-hex-placeholder");
  const token = await new SignJWT({ sub: user.id.toString(), email: user.email, emailVerified: true, sessionVersion: 0 })
    .setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("1h").sign(secret);
  const res = await fetch("http://localhost:3000/api/admin/brand-kit", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: "mg_session=" + token },
    body: JSON.stringify({ appName: "Test", primaryColor: "#059669" }),
  });
  lines.push("POST /api/admin/brand-kit status=" + res.status + " body=" + JSON.stringify(await res.json()).slice(0, 200));
  const res2 = await fetch("http://localhost:3000/api/profile/me", { headers: { Cookie: "mg_session=" + token } });
  lines.push("GET /api/profile/me status=" + res2.status);
  await prisma.user.delete({ where: { id: user.id } }).catch(() => {});
  await prisma.$disconnect();
  fs.writeFileSync("/tmp/http-probe.txt", lines.join("\n"));
})().catch((e) => { fs.writeFileSync("/tmp/http-probe.txt", "FAIL " + e.message); });

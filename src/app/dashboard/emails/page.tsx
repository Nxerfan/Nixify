import { redirect } from "next/navigation";

/**
 * /dashboard/emails — permanent redirect to the real Deliveries page.
 *
 * The former "Sent Emails" placeholder was replaced by /dashboard/deliveries
 * (wired to GET /api/dashboard/deliveries). This route is preserved so
 * existing links and guides keep working; it simply forwards.
 */
export default function EmailsRedirectPage() {
  redirect("/dashboard/deliveries");
}

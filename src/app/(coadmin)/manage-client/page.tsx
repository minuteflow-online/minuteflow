// The same client Admin a client login sees at /client/admin — every panel
// goes through /api/client-admin/*, which lets a co-admin in for the client
// they're working for (requireClientOrgVaIds).
export { default } from "@/app/(client)/client/admin/page";

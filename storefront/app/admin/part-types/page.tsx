import { redirect } from "next/navigation";

// Part types now live on the Categories page. Old links still work.
export default function PartTypesPage() {
  redirect("/admin/categories");
}

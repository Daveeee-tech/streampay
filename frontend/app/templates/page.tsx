import type { Metadata } from "next";

import { readTemplateGalleryAction } from "@/app/actions";
import TemplateGallery from "@/components/TemplateGallery";
import { GALLERY_COPY } from "@/lib/template-gallery";

export const metadata: Metadata = {
  title: GALLERY_COPY.title,
  description: GALLERY_COPY.intro,
};

/**
 * Template marketplace gallery (#792): read-only discovery of
 * governor-approved templates. The server action enumerates the admin
 * registry and reads each template; the client component only filters,
 * compares, and links Active templates to the stream form.
 */
export default function TemplatesPage() {
  return <TemplateGallery loadGallery={readTemplateGalleryAction} />;
}

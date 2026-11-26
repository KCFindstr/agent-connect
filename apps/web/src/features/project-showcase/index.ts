/** Project Showcase & Management: code-split modal entry plus the navigator contract the shell supplies. */
export type { ProjectShowcaseNavigator } from "./types";

/** Lazily fetch the modal chunk (`React.lazy` + idle prefetch in the app's modal layer). */
export const loadProjectShowcaseModal = () => import("./ProjectShowcaseModal");

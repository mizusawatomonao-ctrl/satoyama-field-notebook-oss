// The retired v1 write UI is replaced by G0 read-only expectations.
// Metadata/Queue algorithms remain covered by unit and pre-freeze DB contracts.
import { legacyReadOnlyTest } from "./g0-fixtures";
legacyReadOnlyTest("correction");

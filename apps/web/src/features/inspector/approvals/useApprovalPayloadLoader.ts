import type { ApprovalId } from "@acr/shared-types";
import { useCallback, useEffect, useRef, useState } from "react";

import { useGuildStore } from "../../../stores";

export function useApprovalPayloadLoader(approvalId: ApprovalId, needed: boolean, autoLoad: boolean) {
  const fetchPayload = useGuildStore((state) => state.fetchApprovalPayload);
  const cardRef = useRef<HTMLElement>(null);
  const fetching = useRef(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    if (fetching.current) return;
    fetching.current = true;
    setLoading(true);
    try {
      setFailed(!(await fetchPayload(approvalId)));
    } finally {
      fetching.current = false;
      setLoading(false);
    }
  }, [approvalId, fetchPayload]);

  useEffect(() => {
    const card = cardRef.current;
    if (!autoLoad || !needed || !card || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      observer.disconnect();
      void load();
    });
    observer.observe(card);
    return () => observer.disconnect();
  }, [autoLoad, needed, load]);

  return { cardRef, failed, load, loading };
}

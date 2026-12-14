import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, ScrollView, View } from "react-native";
import { Stack, useRouter } from "expo-router";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import type { Schema } from "@esmart/api-client";
import { useTheme } from "@esmart/ui/theme/ThemeProvider";
import { Avatar } from "@esmart/ui/components/Avatar";
import { Button } from "@esmart/ui/components/Button";
import { Card } from "@esmart/ui/components/Card";
import { Cell, DataTable, type Column } from "@esmart/ui/components/DataTable";
import { EmptyState } from "@esmart/ui/components/EmptyState";
import { Segmented, TextField } from "@esmart/ui/components/Field";
import { SearchBar } from "@esmart/ui/components/SearchBar";
import { Sheet } from "@esmart/ui/components/Sheet";
import { Text } from "@esmart/ui/components/Text";
import { ListRow } from "@esmart/ui/components/ListRow";
import { useToast } from "@esmart/ui/components/Toast";
import { SHOW_SCROLLBAR, useIsDesktop } from "@esmart/ui/theme/breakpoints";
import { documentKindLabel } from "@esmart/core/labels";
import { formatDate } from "@esmart/core/lib/date";
import { formatMoney } from "@esmart/core/lib/format";
import type { DocumentKind } from "@esmart/core/types";
import { api } from "../../../remote/api";
import { describeError } from "../../../remote/errors";
import { keepWithin } from "../../../remote/keepWithin";
import { refreshSoon } from "../../../remote/refresh";
import { useAppStore } from "../../../store/appStore";
import { useCurrentUser } from "../../../store/selectors";
import { useApprovalActions } from "../../../features/approvals/ApprovalBanner";
import { detailRouteFor } from "../../../features/documents/DocumentEditor";
import { ListSkeleton, MoreRowsSkeleton } from "../../../components/ScreenSkeleton";
import { useDebounced } from "../../../components/useDebounced";
import { pagedTableProps } from "../../../components/pagedTable";

type WaitingDocument = Schema<"ApprovalDocument">;
type PaymentRequest = Schema<"PaymentRequest">;
type Tab = "documents" | "payments";

/** A desktop table fetches a server page at a time and pages through it; a phone shows more on asking. */
const DESKTOP_PAGE = 50;
const PHONE_PAGE = 25;

/** The documents waiting, oldest request first, a page at a time; the first page carries the counts. */
function useWaitingDocuments(q: string, kind: DocumentKind | null, limit: number) {
  const companyId = useAppStore((s) => s.activeCompanyId);
  const query = useInfiniteQuery({
    // Under ["approvals", companyId], so an approval or a send-back anywhere refreshes it.
    queryKey: ["approvals", companyId, "pages", { q, kind, limit }],
    enabled: !!companyId,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const { data, error } = await api.GET("/companies/{companyId}/approvals", {
        params: { path: { companyId }, query: { q: q || undefined, kind: kind ? [kind] : undefined, limit, cursor: pageParam } },
        signal,
      });
      if (error || !data) throw error ?? new Error("No data");
      return data;
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    placeholderData: keepWithin(companyId),
  });
  const first = query.data?.pages[0];
  return {
    ...query,
    rows: query.data?.pages.flatMap((p) => p.data) ?? [],
    total: first?.total,
    byKind: first?.byKind ?? [],
  };
}

/** The payments over the payment rule waiting, oldest request first, a page at a time. */
function useWaitingPayments(q: string, limit: number) {
  const companyId = useAppStore((s) => s.activeCompanyId);
  const query = useInfiniteQuery({
    // Under ["paymentRequests", companyId], which the payment form refreshes when it asks.
    queryKey: ["paymentRequests", companyId, "pages", { q, limit }],
    enabled: !!companyId,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const { data, error } = await api.GET("/companies/{companyId}/payment-requests", {
        params: { path: { companyId }, query: { q: q || undefined, limit, cursor: pageParam } },
        signal,
      });
      if (error || !data) throw error ?? new Error("No data");
      return data;
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    placeholderData: keepWithin(companyId),
  });
  return { ...query, rows: query.data?.pages.flatMap((p) => p.data) ?? [], total: query.data?.pages[0]?.total };
}

/** What waits for an owner or admin: documents and payments over an approval rule's amount, oldest first. */
export default function ApprovalsScreen() {
  const t = useTheme();
  const desktop = useIsDesktop();
  const router = useRouter();
  const toast = useToast();
  const { t: tr } = useTranslation(["sales", "common"]);
  const companyId = useAppStore((s) => s.activeCompanyId);
  const role = useCurrentUser()?.role ?? "";
  const canDecide = role === "owner" || role === "admin";
  const { approve, reject: sendBack } = useApprovalActions();
  const queryClient = useQueryClient();

  // One search for both tabs, so their counts say where what's searched for is.
  const [search, setSearch] = useState("");
  const q = useDebounced(search.trim());
  const [kind, setKind] = useState<DocumentKind | null>(null);
  const limit = desktop ? DESKTOP_PAGE : PHONE_PAGE;
  const docs = useWaitingDocuments(q, kind, limit);
  const payments = useWaitingPayments(q, limit);
  // Every kind the search finds, whatever kind is picked: the tab's count and the chips.
  const docCount = docs.byKind.reduce((a, b) => a + b.count, 0);
  const payCount = payments.total ?? 0;
  // Opens on the documents, or on the payments when only payments wait.
  const [picked, setTab] = useState<Tab | null>(null);
  const tab: Tab = picked ?? (!docs.isLoading && !payments.isLoading && docCount === 0 && payCount > 0 ? "payments" : "documents");
  const filtered = !!q || !!kind;

  // A payment request being turned down, or a document being sent back, with the reason.
  const [declining, setDeclining] = useState<{ id: string; what: "payment" | "document" } | null>(null);
  const [why, setWhy] = useState("");
  /** Closed without sending: the reason typed goes with it, so the next one starts empty. */
  const closeDecline = () => {
    setDeclining(null);
    setWhy("");
  };
  // The document whose Approve or Send back is on its way: its buttons stay busy until the server answers.
  const [deciding, setDeciding] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const decideDocument = async (id: string, number: string, verdict: "approve" | "reject") => {
    setDeciding(id);
    try {
      if (verdict === "approve") await approve(id);
      else await sendBack(id, why.trim());
      toast.show(tr(verdict === "approve" ? "sales:approval.approved" : "sales:approval.sentBack"), "success", {
        icon: verdict === "approve" ? "check" : "undo-variant",
        detail: number,
      });
      setDeclining(null);
      setWhy("");
    } catch (err) {
      toast.show(describeError(err, tr), "error");
    } finally {
      setDeciding(null);
    }
  };

  const decidePayment = async (id: string, verdict: "approve" | "reject") => {
    setBusy(true);
    try {
      const res =
        verdict === "approve"
          ? await api.POST("/companies/{companyId}/payment-requests/{id}/approve", { params: { path: { companyId, id } } })
          : await api.POST("/companies/{companyId}/payment-requests/{id}/reject", {
              params: { path: { companyId, id } },
              body: { note: why.trim() },
            });
      if (res.error) throw res.error;
      toast.show(tr(verdict === "approve" ? "sales:approval.paymentApproved" : "sales:approval.paymentRejected"), "success", {
        icon: verdict === "approve" ? "check" : "close",
        detail: res.data?.payment.number || undefined,
      });
      setDeclining(null);
      setWhy("");
      refreshSoon();
      await queryClient.invalidateQueries({ queryKey: ["paymentRequests", companyId] });
    } catch (err) {
      toast.show(describeError(err, tr), "error");
    } finally {
      setBusy(false);
    }
  };

  /** Its number, if it has one: a document waits as a draft, and a draft is numbered only when it's issued. */
  const numberOf = (d: WaitingDocument) => (!d.number || d.number.endsWith("-DRAFT") ? undefined : d.number);

  const documentButtons = (d: WaitingDocument) =>
    canDecide ? (
      <View style={{ flexDirection: "row", gap: t.spacing.sm }}>
        <Button
          title={tr("sales:approval.reject")}
          size="sm"
          variant="secondary"
          disabled={deciding !== null}
          onPress={() => setDeclining({ id: d.id!, what: "document" })}
        />
        <Button
          title={tr("sales:approval.approve")}
          size="sm"
          loading={deciding === d.id && declining === null}
          disabled={deciding !== null}
          onPress={() => void decideDocument(d.id!, d.number ?? "", "approve")}
        />
      </View>
    ) : undefined;

  const paymentButtons = (r: PaymentRequest) =>
    canDecide ? (
      <View style={{ flexDirection: "row", gap: t.spacing.sm }}>
        <Button title={tr("sales:approval.reject")} size="sm" variant="secondary" disabled={busy} onPress={() => setDeclining({ id: r.id, what: "payment" })} />
        <Button title={tr("sales:approval.approve")} size="sm" disabled={busy} onPress={() => void decidePayment(r.id, "approve")} />
      </View>
    ) : undefined;

  const openDocument = (d: WaitingDocument) => router.push(detailRouteFor(d.kind!, d.id!) as never);

  const chipStyle = (active: boolean) => ({
    height: 36,
    justifyContent: "center" as const,
    paddingHorizontal: t.spacing.md,
    borderRadius: t.radius.pill,
    backgroundColor: active ? t.c.chip : t.c.paper,
    borderWidth: 1,
    borderColor: active ? t.c.primary : t.c.line,
  });
  // The kinds waiting, to narrow the documents to one; only worth showing when there's more than one.
  const kindChips =
    tab === "documents" && (docs.byKind.length > 1 || kind)
      ? [
          { value: null, label: tr("sales:approval.all"), count: docCount },
          ...docs.byKind.map((b) => ({ value: b.kind as DocumentKind, label: documentKindLabel(tr, b.kind as DocumentKind, 2), count: b.count })),
        ].map((c) => {
          const active = c.value === kind;
          return (
            <Pressable
              key={c.value ?? "all"}
              onPress={() => setKind(c.value)}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              accessibilityLabel={`${c.label} · ${c.count}`}
              hitSlop={{ top: 4, bottom: 4 }}
              style={chipStyle(active)}
            >
              <Text variant="caption" weight="600" tone={active ? "primary" : "muted"}>
                {c.label} · {c.count}
              </Text>
            </Pressable>
          );
        })
      : null;

  const tabs = (
    <Segmented<Tab>
      options={[
        // The counts once they're in, rather than a 0 that then jumps.
        { value: "documents", label: docs.data ? `${tr("sales:approval.documents")} · ${docCount}` : tr("sales:approval.documents") },
        { value: "payments", label: payments.data ? `${tr("sales:approval.payments")} · ${payCount}` : tr("sales:approval.payments") },
      ]}
      value={tab}
      onChange={setTab}
    />
  );
  const clearFilters = () => {
    setSearch("");
    setKind(null);
  };
  const noMatch = (
    <EmptyState
      icon="file-search-outline"
      title={tr("sales:approval.noMatch")}
      message={tr("sales:approval.noMatchBody")}
      actionLabel={filtered ? tr("common:documentList.clearFilters") : undefined}
      onAction={filtered ? clearFilters : undefined}
      compact
    />
  );

  const list = tab === "documents" ? docs : payments;
  const loaded = !docs.isLoading && !payments.isLoading;
  // Nothing waiting at all: not "nothing matches", and no tabs or search to go with it.
  const nothingWaiting = loaded && !docs.isError && !payments.isError && !filtered && !search && docCount === 0 && payCount === 0;
  const failed = (docs.isError && !docs.rows.length) || (payments.isError && !payments.rows.length);

  let body: React.ReactNode;
  if (nothingWaiting) {
    body = <EmptyState icon="check-decagram-outline" title={tr("sales:approval.empty")} message={tr("sales:approval.emptyBody")} />;
  } else if (!loaded && !desktop) {
    body = (
      <View style={{ padding: t.spacing.lg }}>
        <ListSkeleton rows={5} />
      </View>
    );
  } else if (failed && !desktop) {
    // Not "Nothing waiting" when the list couldn't be fetched.
    body = (
      <EmptyState
        icon="cloud-off-outline"
        title={tr("common:table.loadFailed")}
        message={tr("common:documentList.loadFailedBody")}
        actionLabel={tr("common:action.retry")}
        onAction={() => {
          void docs.refetch();
          void payments.refetch();
        }}
      />
    );
  } else if (desktop) {
    const documentColumns: Column<WaitingDocument>[] = [
      {
        key: "document",
        header: tr("sales:approval.document"),
        width: 170,
        render: (d) => (
          <View style={{ gap: 2, maxWidth: "100%" }}>
            <Cell weight="600">{documentKindLabel(tr, d.kind!, 1)}</Cell>
            {numberOf(d) ? <Cell tone="muted">{numberOf(d)}</Cell> : null}
          </View>
        ),
      },
      {
        key: "party",
        header: tr("common:table.party"),
        flex: 2,
        render: (d) => (
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: t.spacing.sm, maxWidth: "100%" }}>
            <Avatar name={d.partyName ?? ""} size={26} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Cell>{d.partyName}</Cell>
            </View>
          </View>
        ),
      },
      { key: "date", header: tr("common:table.date"), width: 120, secondary: true, render: (d) => <Cell tone="muted">{formatDate(d.date ?? "")}</Cell> },
      { key: "requested", header: tr("sales:approval.requested"), width: 130, render: (d) => <Cell tone="muted">{formatDate(d.requestedAt)}</Cell> },
      { key: "amount", header: tr("common:table.amount"), width: 150, align: "right", render: (d) => <Cell weight="600" mono>{d.grandTotal ? formatMoney(d.grandTotal) : "—"}</Cell> },
      ...(canDecide ? [{ key: "decide", header: "", width: 220, align: "right" as const, render: documentButtons }] : []),
    ];
    const paymentColumns: Column<PaymentRequest>[] = [
      {
        key: "party",
        header: tr("common:table.party"),
        flex: 2,
        render: (r) => (
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: t.spacing.sm, maxWidth: "100%" }}>
            <Avatar name={r.partyName} size={26} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Cell>{r.partyName}</Cell>
            </View>
          </View>
        ),
      },
      { key: "reference", header: tr("common:table.reference"), width: 160, secondary: true, render: (r) => <Cell tone="muted">{r.payment.reference || "—"}</Cell> },
      { key: "askedBy", header: tr("sales:approval.askedBy"), width: 160, render: (r) => <Cell>{r.requestedByName || "—"}</Cell> },
      { key: "requested", header: tr("sales:approval.requested"), width: 130, render: (r) => <Cell tone="muted">{formatDate(r.requestedAt)}</Cell> },
      { key: "amount", header: tr("common:table.amount"), width: 150, align: "right", render: (r) => <Cell weight="600" mono>{formatMoney(r.amount)}</Cell> },
      ...(canDecide ? [{ key: "decide", header: "", width: 220, align: "right" as const, render: paymentButtons }] : []),
    ];
    const total = tab === "documents" ? docs.total : payments.total;
    body = (
      <View style={{ flex: 1, paddingHorizontal: t.spacing.lg, paddingBottom: t.spacing.lg, gap: t.spacing.md }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: t.spacing.sm }}>
          {tabs}
          <View style={{ width: 380 }}>
            <SearchBar value={search} onChangeText={setSearch} placeholder={tr("sales:approval.search")} />
          </View>
          {kindChips}
          {filtered || search ? (
            <Text variant="caption" tone="primary" weight="600" accessibilityRole="button" onPress={clearFilters}>
              {tr("common:table.clear")}
            </Text>
          ) : null}
          {total !== undefined ? (
            <Text variant="small" tone="muted" style={{ marginLeft: "auto" }}>
              {tr("sales:approval.waiting", { count: total })}
            </Text>
          ) : null}
        </View>
        {tab === "documents" ? (
          <DataTable
            columns={documentColumns}
            rows={docs.rows}
            rowKey={(d) => d.id!}
            onRowPress={openDocument}
            rowLabel={(d) => [[documentKindLabel(tr, d.kind!, 1), numberOf(d)].filter(Boolean).join(" "), d.partyName, d.grandTotal ? formatMoney(d.grandTotal) : ""].filter(Boolean).join(", ")}
            {...pagedTableProps(docs, tr("common:table.loadFailed"), "approvals-documents")}
            totalCount={docs.total}
            empty={docs.isLoading ? null : noMatch}
          />
        ) : (
          <DataTable
            columns={paymentColumns}
            rows={payments.rows}
            rowKey={(r) => r.id}
            rowLabel={(r) => `${r.partyName}, ${formatMoney(r.amount)}`}
            {...pagedTableProps(payments, tr("common:table.loadFailed"), "approvals-payments")}
            totalCount={payments.total}
            empty={payments.isLoading ? null : noMatch}
          />
        )}
      </View>
    );
  } else {
    body = (
      <ScrollView
        contentContainerStyle={{ padding: t.spacing.lg, gap: t.spacing.md }}
        showsVerticalScrollIndicator={SHOW_SCROLLBAR}
        keyboardShouldPersistTaps="handled"
      >
        {tabs}
        <SearchBar value={search} onChangeText={setSearch} placeholder={tr("sales:approval.searchShort")} />
        {kindChips ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: t.spacing.sm, paddingVertical: 4 }}>
            {kindChips}
          </ScrollView>
        ) : null}
        {list.rows.length === 0 ? (
          noMatch
        ) : (
          <Card padded={false}>
            {tab === "documents"
              ? docs.rows.map((d, i) => (
                  <ListRow
                    key={d.id}
                    title={`${documentKindLabel(tr, d.kind!, 1)} · ${d.grandTotal ? formatMoney(d.grandTotal) : ""}`}
                    subtitle={[numberOf(d), d.partyName, formatDate(d.requestedAt, "dd MMM")].filter(Boolean).join(" · ")}
                    right={documentButtons(d)}
                    chevron
                    divider={i < docs.rows.length - 1}
                    onPress={() => openDocument(d)}
                  />
                ))
              : payments.rows.map((r, i) => (
                  <ListRow
                    key={r.id}
                    title={`${formatMoney(r.amount)}${r.payment.reference ? ` · ${r.payment.reference}` : ""}`}
                    subtitle={tr("sales:approval.paymentBy", { party: r.partyName, name: r.requestedByName ?? "" })}
                    right={paymentButtons(r)}
                    divider={i < payments.rows.length - 1}
                  />
                ))}
          </Card>
        )}
        {list.hasNextPage ? (
          <View style={{ alignItems: "center" }}>
            {list.isFetchingNextPage ? (
              <MoreRowsSkeleton />
            ) : (
              <Button title={tr("common:documentList.loadMore")} variant="ghost" size="sm" onPress={() => void list.fetchNextPage()} />
            )}
          </View>
        ) : null}
      </ScrollView>
    );
  }

  return (
    // The page's full column on a desktop, like every other list.
    <View style={{ flex: 1 }}>
      <Stack.Screen options={{ title: tr("sales:approval.title") }} />
      {body}
      <Sheet
        visible={declining !== null}
        onClose={closeDecline}
        title={tr(declining?.what === "payment" ? "sales:approval.paymentReject" : "sales:approval.reject")}
        // The buttons in the sheet's own footer: at the right on a desktop, full width on a phone.
        footer={
          <>
            {desktop ? <Button title={tr("sales:approval.cancel")} variant="secondary" disabled={busy || deciding !== null} onPress={closeDecline} /> : null}
            <Button
              title={tr(declining?.what === "payment" ? "sales:approval.paymentReject" : "sales:approval.sendBack")}
              variant="danger"
              fullWidth={!desktop}
              disabled={!why.trim() || busy || deciding !== null}
              loading={busy || deciding !== null}
              onPress={() => {
                if (!declining) return;
                if (declining.what === "payment") void decidePayment(declining.id, "reject");
                else void decideDocument(declining.id, docs.rows.find((x) => x.id === declining.id)?.number ?? "", "reject");
              }}
            />
          </>
        }
      >
        {/* In line with the title above it. */}
        <View style={{ paddingHorizontal: t.spacing.lg, paddingTop: t.spacing.sm }}>
          <TextField
            label={tr(declining?.what === "payment" ? "sales:approval.paymentWhy" : "sales:approval.why")}
            value={why}
            onChangeText={setWhy}
            maxLength={500}
            multiline
            autoFocus={desktop}
          />
        </View>
      </Sheet>
    </View>
  );
}

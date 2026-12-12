import {
  type PluginButtonContentProps,
  type PluginButtonIconProps,
  type PluginHostProps,
  useHosts,
  useRpc,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  Animated, AppState, Easing, Platform, Pressable, StyleSheet, Text, useWindowDimensions, View,
} from "react-native";
import {
  changeGoal,
  formatDuration,
  GoalError,
  goalProviderName,
  isClaudeGoalObjective,
  matchesExpectedGoal,
  readGoal,
  reservedObjectives,
  supportsCodexHandoff,
  unwrapGoal,
  type Goal,
  type GoalAction,
  type GoalProgress,
  type GoalProvider,
  type GoalSnapshot,
} from "../shared/goal";
import { type GoalShortcuts, shortcutSettings } from "../shared/shortcuts";
import { messages } from "./messages";
import { GoalKeyboardScope, shortcutLabel } from "./shortcuts";
import { useReducedMotion } from "./web";

function goalKey(hostId: string, agentId: string, provider: GoalProvider) {
  return ["codex-goal", hostId, agentId, provider];
}

function useGoal(hostId: string, agentId: string, provider: GoalProvider) {
  const read = useRpc(readGoal);
  const host = useHosts().find(({ serverId }) => serverId === hostId);
  const reachable = !host || host.status === "online";
  const state = useQuery({
    queryKey: goalKey(hostId, agentId, provider),
    queryFn: () => unwrapGoal(read({ agentId, provider })),
    enabled: reachable,
    staleTime: 1000,
    retry: 1,
    retryDelay: 750,
    refetchInterval: ({ state }) =>
      state.status === "error" || state.data?.goal?.status === "active" ? 3000 : 10000,
  });

  const { isError, errorUpdatedAt, dataUpdatedAt, refetch } = state;
  const readFailed = isError || errorUpdatedAt > dataUpdatedAt;
  useEffect(() => {
    if (Platform.OS === "web" || !reachable || !readFailed) return;
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") void refetch({ cancelRefetch: false });
    });
    return () => subscription.remove();
  }, [reachable, readFailed, refetch]);

  return { state, readFailed };
}

function useGoalTime(snapshot: GoalSnapshot | undefined, receivedAt: number, stale: boolean) {
  const liveSeconds = stale ? null : snapshot?.liveSeconds ?? null;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (liveSeconds === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [liveSeconds, receivedAt]);

  return {
    estimated: liveSeconds !== null,
    seconds: liveSeconds === null
      ? snapshot?.goal?.seconds ?? undefined
      : liveSeconds + Math.floor(Math.max(0, now - receivedAt) / 1000),
  };
}

export type GoalSubscriptionStatus = "ready" | "failed" | "retrying";

const goalStatusIcons = {
  unset: { name: "Target", color: "#6d7988" },
  active: { name: "CirclePlay", color: "#31844d" },
  paused: { name: "CirclePause", color: "#9b7d15" },
  blocked: { name: "OctagonX", color: "#c8475d" },
  usage_limited: { name: "Clock", color: "#1d8690" },
  budget_limited: { name: "CircleDollarSign", color: "#8a64c4" },
  complete: { name: "BadgeCheck", color: "#3a78c9" },
  unavailable: { name: "TriangleAlert", color: "#c0672d" },
} satisfies Record<Goal["status"] | "unset" | "unavailable", { name: string; color: string }>;

function GoalStatusIcon({ status, size }: { status: keyof typeof goalStatusIcons; size: number }) {
  const { name, color } = goalStatusIcons[status];
  return <Icon name={name} color={color} size={size} />;
}

function GoalPillIcon({ status, chineseLabel = false }: { status: keyof typeof goalStatusIcons; chineseLabel?: boolean }) {
  return (
    <View style={{ transform: [{ translateY: chineseLabel ? 0.5 : -0.5 }] }}>
      <GoalStatusIcon status={status} size={16} />
    </View>
  );
}

const panelStatusIconSize = 20;
const objectiveEditorMinHeight = 86;
const objectiveEditorPadding = 10;
const objectiveLineHeight = 21;
const handoffEditorMaxHeight = 5 * objectiveLineHeight + objectiveEditorPadding + 2;

function GoalWarningIcon() {
  return (
    <View style={{ flexShrink: 0 }}>
      <GoalStatusIcon status="unavailable" size={panelStatusIconSize} />
    </View>
  );
}

export function createGoalIcon(
  updateButton: (label: string, title: string) => void,
  useSubscriptionStatus: () => GoalSubscriptionStatus,
  provider: GoalProvider,
) {
  return function GoalIcon(props: PluginButtonIconProps) {
    const status = useSubscriptionStatus();
    const { t } = useTranslation(messages);
    const unavailable = status !== "ready";
    const failureTitle = props.layout.compact ? "Goal" : t("syncFailed");
    useEffect(() => {
      if (unavailable) updateButton("Goal", failureTitle);
    }, [unavailable, failureTitle]);
    if (unavailable) {
      return <GoalPillIcon status="unavailable" />;
    }
    return props.context === "agent" ? <GoalIndicator {...props} provider={provider} updateButton={updateButton} /> : null;
  };
}

function GoalIndicator({
  host, agentId, layout, provider, updateButton,
}: Extract<PluginButtonIconProps, { context: "agent" }> & {
  provider: GoalProvider;
  updateButton: (label: string, title: string) => void;
}) {
  const { state: { data, dataUpdatedAt, error }, readFailed } = useGoal(host.id, agentId, provider);
  const { t, locale } = useTranslation(messages);
  const goal = data?.goal;
  const failed = readFailed || data?.unconfirmed;
  const status = failed ? t("readFailed") : goal ? t(`status.${goal.status}`) : null;
  const { seconds } = useGoalTime(data, dataUpdatedAt, readFailed);
  const elapsed = seconds === undefined ? null : formatDuration(seconds);
  const rounds = goal?.rounds === undefined ? null : t("rounds", { count: goal.rounds });
  const unavailable = error instanceof GoalError && ["openCodeConnection", "unsupported", "claudeVersion"].includes(error.code);
  const showReadFailure = failed && !unavailable && elapsed === null && rounds === null;
  const label = unavailable ? t("pillUnsupportedProvider", { provider: provider === "claude" ? "Claude" : goalProviderName(provider) }) :
    elapsed ?? rounds ?? (showReadFailure ? t("pillReadFailed") : "Goal");
  const title = layout.compact ? "Goal" :
    [data?.source === "plugin" ? t("pluginGoal") : "Codex Goal", status, elapsed ? t("elapsed", { time: elapsed }) : rounds]
      .filter(Boolean).join(" · ");
  useEffect(() => updateButton(label, title), [label, title, updateButton]);
  return (
    <GoalPillIcon
      status={failed ? "unavailable" : goal?.status ?? "unset"}
      chineseLabel={showReadFailure && locale.startsWith("zh")}
    />
  );
}

type SubscriptionRetry = { retrying: boolean; onRetry: () => void };

export function GoalPopover(props: PluginButtonContentProps & { provider: GoalProvider; sync?: SubscriptionRetry }) {
  const { width, height } = useWindowDimensions();
  const settings = useSettings(shortcutSettings);
  const [compactContentHeight, setCompactContentHeight] = useState(0);
  if (props.context !== "agent") return null;

  const bindings = Platform.OS === "web" && settings.status === "ready" ? settings.values : undefined;
  const { compact } = props.layout;
  const maxObjectiveHeight = compact ? undefined : Math.min(300, Math.max(112, height - 168));
  const contents = (
    <>
      {props.sync && (
        <GoalKeyboardScope bindings={bindings} actions={{ retry: props.sync.retrying ? undefined : props.sync.onRetry }}>
          <GoalSubscriptionNotice theme={props.theme} {...props.sync} shortcut={bindings?.retry} />
        </GoalKeyboardScope>
      )}
      <View style={props.sync ? { display: "none" } : undefined}>
        <GoalControls
          key={`${props.agentId}:${props.provider}`}
          {...props}
          bindings={props.sync ? undefined : bindings}
          maxObjectiveHeight={maxObjectiveHeight}
        />
      </View>
    </>
  );
  if (compact) {
    const availableHeight = Math.floor(height * 0.64);
    const panelHeight = compactContentHeight > 0 ? Math.min(compactContentHeight, availableHeight) : availableHeight;
    return (
      <ScrollView
        keyboardShouldPersistTaps="handled"
        onContentSizeChange={(_, contentHeight) => setCompactContentHeight(Math.ceil(contentHeight))}
        style={{ flexGrow: 0, flexShrink: 0, height: panelHeight }}
        contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: 8 }}
      >
        {contents}
      </ScrollView>
    );
  }
  return (
    <View style={[styles.popover, { width: Math.min(394, Math.max(0, width - 56)) }]}>
      {contents}
    </View>
  );
}

export function GoalSubscriptionNotice({
  theme, retrying, onRetry, shortcut,
}: Pick<PluginHostProps, "theme"> & SubscriptionRetry & { shortcut?: string }) {
  const { colors } = theme;
  const { t } = useTranslation(messages);
  return (
    <View style={{ gap: 10, paddingVertical: 4 }}>
      <View style={styles.statusRow}>
        <GoalWarningIcon />
        <Text style={[styles.statusLabel, { color: colors.foreground, fontWeight: "600" }]}>{t("syncFailed")}</Text>
      </View>
      <Text accessibilityLiveRegion="polite" style={{ color: colors.foregroundMuted }}>
        {t(retrying ? "syncing" : "syncFailedDetail")}
      </Text>
      <Pressable
        {...webShortcutProps(shortcut)}
        accessibilityRole="button"
        accessibilityState={{ disabled: retrying, busy: retrying }}
        disabled={retrying}
        onPress={onRetry}
        style={({ pressed }) => ({
          alignSelf: "flex-start",
          minHeight: 36,
          justifyContent: "center",
          paddingHorizontal: 12,
          borderRadius: 7,
          backgroundColor: pressed ? colors.surface2 : colors.surface1,
          opacity: retrying ? 0.55 : 1,
        })}
      >
        <Text style={{ color: colors.foreground }}>{t(retrying ? "retrying" : "action.retry")}</Text>
      </Pressable>
    </View>
  );
}

function GoalReadError({ theme, message }: Pick<PluginHostProps, "theme"> & { message: string }) {
  return (
    <View style={styles.statusRow}>
      <GoalWarningIcon />
      <Text accessibilityLiveRegion="polite" style={[styles.statusLabel, { color: theme.colors.foreground }]}>
        {message}
      </Text>
    </View>
  );
}

function GoalControls({
  theme, host, agentId, layout, provider, maxObjectiveHeight, bindings,
}: Extract<PluginButtonContentProps, { context: "agent" }> & {
  provider: GoalProvider;
  maxObjectiveHeight?: number;
  bindings?: GoalShortcuts;
}) {
  const { state, readFailed } = useGoal(host.id, agentId, provider);
  const { t } = useTranslation(messages);
  const cache = useQueryClient();
  const change = useRpc(changeGoal);
  const key = goalKey(host.id, agentId, provider);
  const [draft, setDraft] = useState<{ objective: string; base: GoalSnapshot } | null>(null);
  const [confirmClear, setConfirmClear] = useState<GoalSnapshot | null>(null);
  const [objectiveEditorHeight, setObjectiveEditorHeight] = useState(objectiveEditorMinHeight);
  const mutation = useMutation({
    mutationFn: ({ action, base }: { action: GoalAction; base: GoalSnapshot }) => unwrapGoal(change({
      agentId, provider, action, threadId: base.threadId, expected: base.goal,
      handoff: action.kind === "set" && provider === "codex" ? base.handoff : undefined,
    })),
    onSuccess: async (snapshot) => {
      await cache.cancelQueries({ queryKey: key });
      cache.setQueryData(key, snapshot);
      setDraft(null);
      setConfirmClear(null);
    },
    onSettled: () => {
      void cache.invalidateQueries({ queryKey: key });
    },
  });

  const { colors } = theme;
  const actionProps = { theme, compact: layout.compact };
  const snapshot = state.data;
  const readError = state.error instanceof GoalError ? t(`error.${state.error.code}`) :
    readFailed ? t("error.readRequest") : null;
  const changeError = mutation.error instanceof GoalError ? t(`error.${mutation.error.code}`) :
    mutation.error ? t("error.changeRequest") : null;
  const retry = readFailed && !state.isFetching ? () => void state.refetch({ cancelRefetch: false }) : undefined;
  const retryAction = readFailed && (
    <Action {...actionProps} icon="RotateCw" label={t("action.retry")} shortcut={bindings?.retry} onPress={retry} />
  );
  if (!snapshot) {
    return (
      <GoalKeyboardScope bindings={bindings} actions={{ retry }}>
        {readError ? (
          <GoalReadError theme={theme} message={readError} />
        ) : (
          <Text style={{ color: colors.foreground }} accessibilityLiveRegion="polite">{t("loading")}</Text>
        )}
        {retryAction}
      </GoalKeyboardScope>
    );
  }

  const goal = snapshot.goal;
  const busy = mutation.isPending || readFailed;
  const editing = !confirmClear && (Boolean(draft) || !goal);
  const staleDraft = draft && !matchesExpectedGoal(snapshot, draft.base.threadId, draft.base.goal);
  const staleConfirmation = confirmClear && !matchesExpectedGoal(snapshot, confirmClear.threadId, confirmClear.goal);
  const handoff = !goal && !readFailed ? snapshot.handoff : undefined;
  const selectedHandoff = draft ? draft.base.handoff : handoff;
  const codexHandoff = provider === "codex" && supportsCodexHandoff(selectedHandoff?.provider) ? selectedHandoff : undefined;
  const displayedHandoff = codexHandoff ?? (!draft ? handoff : undefined);
  const objective = draft?.objective ?? handoff?.objective ?? "";
  const normalized = objective.trim();
  const invalidObjective = provider === "claude" && !isClaudeGoalObjective(normalized)
    ? t("error.claudeObjective")
    : reservedObjectives.test(normalized) ? t("error.invalidObjective") : null;
  const actionError = staleDraft || staleConfirmation ? t("error.staleAction") :
    invalidObjective ?? changeError;
  const submit = (action: GoalAction, base = snapshot) => mutation.mutate({ action, base });
  const dismiss = () => {
    setDraft(null);
    setConfirmClear(null);
    mutation.reset();
  };
  const pluginGoal = snapshot.source === "plugin";
  const canPause = goal?.status === "active";
  const canResume = goal && (goal.status === "paused" ||
    (provider !== "claude" && provider !== "antigravity" && ["blocked", "usage_limited"].includes(goal.status)));
  const canClear = goal && (provider !== "claude" || goal.status === "active" || goal.status === "paused");
  const replacesGoal = !pluginGoal && provider !== "codex";
  const viewing = !editing && !confirmClear;
  const save = !busy && editing && !staleDraft && normalized && !invalidObjective && normalized !== goal?.objective
    ? () => submit({ kind: "set", objective: normalized }, draft?.base) : undefined;
  const edit = !busy && viewing && goal ? () => setDraft({ objective: goal.objective, base: snapshot }) : undefined;
  const clear = !busy && viewing && canClear ? () => setConfirmClear(snapshot) : undefined;
  const pauseResume = !busy && viewing && (canPause || canResume)
    ? () => submit({ kind: canPause ? "pause" : "resume" }) : undefined;
  const progress = readFailed ? null : snapshot.progress;
  const sizingText = objective === "" || objective.endsWith("\n") ? `${objective}\u200B` : objective;
  const editorHeightLimit = maxObjectiveHeight ?? 180;
  const objectiveEditorMaxHeight = displayedHandoff ? Math.min(handoffEditorMaxHeight, editorHeightLimit) : editorHeightLimit;

  return (
    <GoalKeyboardScope bindings={bindings} actions={{ save, edit, clear, pauseResume, retry }}>
      <View style={styles.header}>
        <View aria-hidden style={styles.headerIcon}>
          <GoalStatusIcon status={snapshot.unconfirmed ? "unavailable" : goal?.status ?? "unset"} size={panelStatusIconSize} />
        </View>
        <View style={styles.headerText}>
          <Text style={[styles.title, { color: colors.foreground }]}>{goal ? t(`status.${goal.status}`) : t("setup")}</Text>
          {pluginGoal && <Text style={[styles.caption, { color: colors.foregroundMuted }]}>{t("pluginGoal")}</Text>}
        </View>
        {goal && (
          <GoalTime theme={theme} snapshot={snapshot} receivedAt={state.dataUpdatedAt} stale={readFailed} />
        )}
      </View>

      {editing ? (
        <View>
          {displayedHandoff && (
            <Text style={[styles.caption, { color: colors.foregroundMuted, marginBottom: 6 }]}>
              {codexHandoff?.status ? t("goalFromStatus", {
                provider: goalProviderName(codexHandoff.provider), status: t(`status.${codexHandoff.status}`),
              }) : t("goalFrom", { provider: goalProviderName(displayedHandoff.provider) })}
              {displayedHandoff.seconds !== undefined &&
                ` · ${t("elapsed", { time: formatDuration(displayedHandoff.seconds) }).replace(/ /g, " ")}`}
            </Text>
          )}
          <View>
            {/* The sheet owns native input placement. Measure text without adding a layout row. */}
            <View
              aria-hidden
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              pointerEvents="none"
              onLayout={({ nativeEvent: { layout: measured } }) => setObjectiveEditorHeight(Math.ceil(measured.height))}
              style={[styles.editorMeasure, { minHeight: objectiveEditorMinHeight, maxHeight: objectiveEditorMaxHeight }]}
            >
              <Text style={[styles.bodyText, { padding: objectiveEditorPadding + 1 }]}>{sizingText}</Text>
            </View>
            <TextInput
              accessibilityLabel={t("objective")}
              autoFocus={Platform.OS === "web" && (!layout.compact || Boolean(draft))}
              editable={!busy}
              multiline
              placeholder={t("placeholder", { provider: goalProviderName(provider) })}
              placeholderTextColor={colors.foregroundMuted}
              value={objective}
              onChangeText={(text) => setDraft({ objective: text, base: draft?.base ?? snapshot })}
              style={{
                height: Math.min(objectiveEditorHeight, objectiveEditorMaxHeight),
                padding: objectiveEditorPadding,
                borderWidth: 1,
                borderRadius: 8,
                borderColor: colors.border,
                color: colors.foreground,
                fontSize: 14,
                lineHeight: objectiveLineHeight,
                textAlignVertical: "top",
              }}
            />
          </View>
        </View>
      ) : goal && (
        <GoalOverview
          key={goal.id}
          {...actionProps}
          goal={goal}
          progress={progress}
          maxHeight={maxObjectiveHeight}
        />
      )}

      {(readError || snapshot.unconfirmed) && <GoalReadError theme={theme} message={readError ?? t("error.unconfirmed")} />}
      {actionError && (
        <Text accessibilityLiveRegion="polite" style={{ color: colors.foreground }}>
          {actionError}
        </Text>
      )}

      {confirmClear && (
        <Text style={{ color: colors.foreground }}>{t("confirmClear")}</Text>
      )}

      <View style={[styles.actions, { borderTopColor: colors.border }]}>
        {confirmClear ? (
          <>
            <Action {...actionProps} key="confirm-clear" icon="Trash2" label={t("action.confirmClear")} destructive
              onPress={busy || staleConfirmation ? undefined : () => submit({ kind: "clear" }, confirmClear)} />
            <Action {...actionProps} key="cancel-clear" icon="X" label={t("action.cancel")} focusOnMount
              onPress={mutation.isPending ? undefined : dismiss} />
          </>
        ) : editing ? (
          <>
            <Action
              {...actionProps}
              icon={goal || codexHandoff ? "Check" : "Play"}
              label={t(!goal ? codexHandoff ? "action.adopt" : pluginGoal ? "action.save" : "action.start" : replacesGoal ? "action.replace" :
                goal.status === "active" ? "action.save" : "action.saveAndResume")}
              shortcut={bindings?.save}
              showLabel={Boolean(codexHandoff)}
              tooltipEnd={Boolean(codexHandoff)}
              onPress={save}
            />
            {(goal || staleDraft) && (
              <Action {...actionProps} icon="X" label={t("action.cancel")} onPress={mutation.isPending ? undefined : dismiss} />
            )}
          </>
        ) : (
          <>
            {canPause && (
              <Action {...actionProps} icon="Pause" label={t("action.pause")} shortcut={bindings?.pauseResume} onPress={pauseResume} />
            )}
            {canResume && (
              <Action {...actionProps} icon="Play" label={t("action.resume")} shortcut={bindings?.pauseResume} onPress={pauseResume} />
            )}
            {goal && (
              <Action {...actionProps} icon="Pencil" label={t(replacesGoal ? "action.replace" : "action.edit")}
                shortcut={bindings?.edit} onPress={edit} />
            )}
            {canClear && (
              <View style={styles.trailingAction}>
                <Action {...actionProps} icon="Trash2" label={t("action.clear")} shortcut={bindings?.clear} destructive tooltipEnd
                  onPress={clear} />
              </View>
            )}
          </>
        )}
        {retryAction}
      </View>
      {mutation.isPending && (
        <Text accessibilityLiveRegion="polite" style={{ color: colors.foregroundMuted }}>{t("updating")}</Text>
      )}
    </GoalKeyboardScope>
  );
}

function GoalOverview({ theme, compact, goal, progress, maxHeight }: Pick<PluginHostProps, "theme"> & {
  compact: boolean;
  goal: Goal;
  progress?: GoalProgress | null;
  maxHeight?: number;
}) {
  const { t } = useTranslation(messages);
  const { colors } = theme;
  const objective = <Text selectable style={[styles.bodyText, { color: colors.foreground }]}>{goal.objective}</Text>;
  const body = (
    <View style={styles.overviewBody}>
      {progress?.kind === "task" && (
        <GoalNote theme={theme} label={t("currentTask")} text={progress.task} />
      )}
      {progress?.kind === "blocked" && (
        <>
          <GoalNote theme={theme} label={t("blocker")} text={progress.reason} />
          {progress.userAction && <GoalNote theme={theme} label={t("userAction")} text={progress.userAction} />}
        </>
      )}
      {!progress && goal.status === "blocked" && goal.reason && (
        <GoalNote theme={theme} label={t("blocker")} text={goal.reason} />
      )}
      {!progress && goal.status === "blocked" && !goal.reason && goal.seconds !== null && (
        <Text style={[styles.bodyText, { color: colors.foregroundMuted }]}>{t("blockedDetail")}</Text>
      )}
      {goal.status === "paused" && goal.reason && <GoalNote theme={theme} label={t("pauseReason")} text={goal.reason} />}
      {!progress && objective}
    </View>
  );

  const content = (
    <View style={styles.overview}>
      {body}
      {progress && (
        <GoalObjectiveDisclosure key={goal.id} theme={theme} compact={compact}>
          {objective}
        </GoalObjectiveDisclosure>
      )}
    </View>
  );
  return compact ? <View>{content}</View> : (
    // The inset keeps the host focus ring visible inside the scroll clip.
    <ScrollView style={[styles.overviewScroll, { maxHeight }]} contentContainerStyle={styles.overviewScrollContent}>
      {content}
    </ScrollView>
  );
}

function GoalObjectiveDisclosure({ theme, compact, children }: Pick<PluginHostProps, "theme"> & {
  compact: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation(messages);
  const { colors } = theme;
  const reducedMotion = useReducedMotion();
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [contentHeight, setContentHeight] = useState(0);
  const [reveal] = useState(() => new Animated.Value(0));

  useEffect(() => {
    const target = expanded ? 1 : 0;
    if (reducedMotion) {
      reveal.setValue(target);
      return;
    }
    const animation = Animated.timing(reveal, {
      toValue: target,
      duration: expanded ? 200 : 160,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: false,
      isInteraction: false,
    });
    animation.start();
    return () => animation.stop();
  }, [expanded, reducedMotion, reveal]);

  const height = reveal.interpolate({ inputRange: [0, 1], outputRange: [0, contentHeight] });
  const rotate = reveal.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "180deg"] });
  return (
    <>
      <Pressable
        accessibilityRole="button"
        aria-expanded={expanded}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        onPress={() => setExpanded((value) => !value)}
        style={({ pressed }) => [styles.objectiveToggle, { minHeight: compact ? 44 : 28, opacity: pressed ? 0.7 : 1 }]}
      >
        <Text style={[styles.toggleLabel, { color: hovered ? colors.foreground : colors.foregroundMuted }]}>
          {t(expanded ? "hideObjective" : "showObjective")}
        </Text>
        <Animated.View aria-hidden style={{ flexShrink: 0, transform: [{ rotate }] }}>
          <Icon name="ChevronDown" color={hovered ? colors.foreground : colors.foregroundMuted} size={14} />
        </Animated.View>
      </Pressable>
      <Animated.View
        aria-hidden={!expanded}
        accessibilityElementsHidden={!expanded}
        importantForAccessibility={expanded ? "auto" : "no-hide-descendants"}
        pointerEvents={expanded ? "auto" : "none"}
        style={{ height, opacity: reveal, overflow: "hidden" }}
      >
        <View
          onLayout={({ nativeEvent: { layout } }) => setContentHeight(Math.ceil(layout.height))}
          style={[styles.objective, { borderLeftColor: colors.border }]}
        >
          {children}
        </View>
      </Animated.View>
    </>
  );
}

function GoalNote({ theme, label, text }: Pick<PluginHostProps, "theme"> & { label: string; text: string }) {
  const { colors } = theme;
  return (
    <View style={{ gap: 4 }}>
      <Text style={[styles.noteLabel, { color: colors.foregroundMuted }]}>{label}</Text>
      <Text selectable style={[styles.bodyText, { color: colors.foreground }]}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  popover: {
    padding: 12,
  },
  statusRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  statusLabel: {
    flexShrink: 1,
    includeFontPadding: false,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  headerIcon: {
    flexShrink: 0,
  },
  headerText: {
    flex: 1,
    gap: 2,
  },
  title: {
    fontSize: 15,
    lineHeight: 20,
    fontWeight: "600",
    includeFontPadding: false,
  },
  caption: {
    fontSize: 12,
    lineHeight: 16,
    includeFontPadding: false,
  },
  bodyText: {
    fontSize: 14,
    lineHeight: objectiveLineHeight,
  },
  overview: {
    gap: 2,
  },
  overviewScroll: {
    margin: -3,
  },
  overviewScrollContent: {
    padding: 3,
  },
  overviewBody: {
    gap: 12,
  },
  noteLabel: {
    fontSize: 12,
    fontWeight: "500",
    includeFontPadding: false,
  },
  objectiveToggle: {
    alignSelf: "flex-start",
    marginTop: 4,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  toggleLabel: {
    fontSize: 13,
    fontWeight: "500",
    includeFontPadding: false,
  },
  objective: {
    position: "absolute",
    left: 0,
    right: 0,
    top: 0,
    paddingLeft: 10,
    paddingVertical: 2,
    borderLeftWidth: 2,
  },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 4,
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  trailingAction: {
    marginLeft: "auto",
  },
  editorMeasure: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    overflow: "hidden",
    opacity: 0,
  },
});

function GoalTime({
  theme, snapshot, receivedAt, stale,
}: Pick<PluginHostProps, "theme"> & { snapshot: GoalSnapshot; receivedAt: number; stale: boolean }) {
  const { seconds } = useGoalTime(snapshot, receivedAt, stale);
  const { t } = useTranslation(messages);
  const rounds = snapshot.goal?.rounds;
  if (seconds === undefined && rounds === undefined) return null;
  return (
    <Text style={[styles.caption, { flexShrink: 0, fontSize: 13, color: theme.colors.foregroundMuted, fontVariant: ["tabular-nums"] }]}>
      {[
        seconds === undefined ? undefined : t("elapsed", { time: formatDuration(seconds) }),
        rounds === undefined ? undefined : t("rounds", { count: rounds }),
      ].filter(Boolean).join(" · ")}
    </Text>
  );
}

function webShortcutProps(shortcut: string | undefined) {
  const ariaKey = shortcut === "Mod+Enter" ? "Control+Enter Meta+Enter" : shortcut;
  return Platform.OS === "web" && ariaKey ? { "aria-keyshortcuts": ariaKey } : {};
}

function Action({
  theme, compact, icon, label, destructive, onPress, shortcut, focusOnMount, tooltipEnd, showLabel,
}: Pick<PluginHostProps, "theme"> & {
  compact: boolean;
  icon: string;
  label: string;
  destructive?: boolean;
  onPress?: () => void;
  shortcut?: string;
  focusOnMount?: boolean;
  tooltipEnd?: boolean;
  showLabel?: boolean;
}) {
  const { colors } = theme;
  const { t } = useTranslation(messages);
  const [hovered, setHovered] = useState(false);
  const button = useRef<View>(null);
  const disabled = !onPress;
  const key = shortcutLabel(shortcut);
  const foreground = showLabel ? colors.accentForeground : destructive ? colors.statusDanger : colors.foreground;
  useEffect(() => {
    if (Platform.OS === "web" && focusOnMount) button.current?.focus();
  }, [focusOnMount]);
  const height = compact ? 44 : 36;
  return (
    <View style={[showLabel && styles.trailingAction, { position: "relative", zIndex: hovered ? 1 : 0 }]}>
      <Pressable
        ref={button}
        {...webShortcutProps(shortcut)}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={onPress}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        style={({ pressed }) => ({
          width: showLabel ? undefined : compact ? 44 : 36,
          height,
          flexDirection: "row",
          gap: 6,
          paddingHorizontal: showLabel ? 12 : 0,
          borderRadius: 8,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: showLabel ? colors.accent :
            !disabled && (hovered || pressed) ? colors.surface2 : "transparent",
          opacity: disabled ? 0.4 : showLabel && (hovered || pressed) ? 0.85 : 1,
        })}
      >
        <Icon name={icon} size={compact ? 20 : 18} color={foreground} />
        {showLabel && <Text style={{ color: foreground, fontSize: 13, fontWeight: "600" }}>{label}</Text>}
      </Pressable>
      {hovered && (!showLabel || key) && (
        <View
          pointerEvents="none"
          aria-hidden
          style={{
            position: "absolute",
            bottom: height + 4,
            ...(tooltipEnd ? { right: 0 } : { left: 0 }),
            paddingHorizontal: 8,
            paddingVertical: 5,
            borderRadius: 5,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface2,
          }}
        >
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 12 }}>
            {key ? t("shortcutHint", { action: label, key }) : label}
          </Text>
        </View>
      )}
    </View>
  );
}

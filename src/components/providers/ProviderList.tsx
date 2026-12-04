import { CSS } from "@dnd-kit/utilities";
import {
  DndContext,
  DragOverlay,
  closestCenter,
  type DraggableAttributes,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { flushSync } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import { Search, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "@/lib/toast";
import type { OpenClawProviderConfig, Provider } from "@/types";
import type { AppId } from "@/lib/api";
import { providersApi } from "@/lib/api/providers";
import { extractErrorMessage } from "@/utils/errorUtils";
import { useDragSort } from "@/hooks/useDragSort";
import {
  useOpenClawLiveProviderIds,
  useOpenClawDefaultModel,
} from "@/hooks/useOpenClaw";
import {
  useHermesLiveProviderIds,
  useHermesModelConfig,
} from "@/hooks/useHermes";
import { useStreamCheck } from "@/hooks/useStreamCheck";
import { ProviderCard } from "@/components/providers/ProviderCard";
import { ProviderEmptyState } from "@/components/providers/ProviderEmptyState";
import {
  useCurrentOmoProviderId,
  useCurrentOmoSlimProviderId,
} from "@/lib/query/omo";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { HelpTip } from "@/components/ui/help-tip";
import { Notice } from "@/components/ui/notice";
import { isTextEditableTarget } from "@/utils/domUtils";
import { usePiCurrentState } from "@/lib/query/pi";
import { isHermesReadOnlyProvider } from "@/config/hermesProviderPresets";
import {
  buildAdditiveSections,
  buildDesktopSections,
  buildSwitchSections,
  type CardPresentation,
  type ProviderSection,
  type SwitchModeInput,
} from "@/components/providers/presentation";

/** 切换式应用（Claude Code / Codex / Gemini CLI / Grok Build）的模式状态和动作，由供应商页传入。 */
export type SwitchModeProps = Omit<SwitchModeInput, "app" | "t" | "providers">;

interface ProviderListProps {
  providers: Record<string, Provider>;
  currentProviderId: string;
  appId: AppId;
  /** 直连切换 / 共存式的添加 / Pi 的启用 / Claude Desktop 的切换 */
  onSwitch: (provider: Provider) => void;
  onEdit: (provider: Provider) => void;
  onDelete: (provider: Provider) => void;
  onRemoveFromConfig?: (provider: Provider) => void;
  onDisableOmo?: () => void;
  onDisableOmoSlim?: () => void;
  onDuplicate: (provider: Provider) => void;
  onConfigureUsage?: (provider: Provider) => void;
  onOpenWebsite: (url: string) => void;
  onOpenTerminal?: (provider: Provider) => void;
  onCreate?: () => void;
  /** OpenClaw 的默认模型、Hermes 的当前供应商 */
  onSetAsDefault?: (provider: Provider, modelId?: string) => void;
  /** 切换式应用必传：按模式 tab 算卡片 */
  switchMode?: SwitchModeProps;
  isLoading?: boolean;
  /** 远端目标（本补丁层）：非空时拖拽排序写远端 SSOT */
  remoteTargetId?: string;
  remoteContainerId?: string;
  /** 远端目标下的 live 供应商 ID 集合（来自 get_remote_providers，additive 按钮态用） */
  remoteLiveIds?: string[];
}

export function ProviderList({
  providers,
  currentProviderId,
  appId,
  onSwitch,
  onEdit,
  onDelete,
  onRemoveFromConfig,
  onDisableOmo,
  onDisableOmoSlim,
  onDuplicate,
  onConfigureUsage,
  onOpenWebsite,
  onOpenTerminal,
  onCreate,
  onSetAsDefault,
  switchMode,
  isLoading = false,
  remoteTargetId,
  remoteContainerId,
  remoteLiveIds,
}: ProviderListProps) {
  const { t } = useTranslation();
  const { checkProvider, isChecking } = useStreamCheck(
    appId,
    remoteTargetId,
    remoteContainerId,
  );
  const { sortedProviders, sensors, handleDragEnd } = useDragSort(
    providers,
    appId,
    remoteTargetId,
    remoteContainerId,
  );

  // 拖拽：被拖的卡画在 DragOverlay 里跟随指针，列表原位留空。
  // 以前（没有浮层）dnd-kit 会给源卡留一条 transform，松手时缓存里的新顺序和这条
  // transform 同时生效，源卡会先被「多推一格」再弹回去——向上拖时最明显。
  // 松手后再给落点亮一圈高亮，1.1s 淡出，告诉用户它落到哪了。
  const [activeDragId, setActiveDragId] = useState<string | null>(null);
  const [activeDragWidth, setActiveDragWidth] = useState<number>();
  const [dropHighlightId, setDropHighlightId] = useState<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  // 松手瞬间本地先提交新顺序：React Query 的通知是 setTimeout(0)，晚一拍才提交，
  // 而 dnd-kit 的落位动画在「active 置空」这次提交里量源卡的位置——量到旧格子
  // 浮层就会飞回原位。这里用 flushSync 把新顺序和 active 置空压进同一次提交。
  const [dropOrder, setDropOrder] = useState<string[] | null>(null);

  const orderedProviders = useMemo(() => {
    if (!dropOrder) return sortedProviders;
    const byId = new Map(sortedProviders.map((provider) => [provider.id, provider]));
    const ordered: Provider[] = [];
    for (const id of dropOrder) {
      const provider = byId.get(id);
      if (provider) {
        ordered.push(provider);
        byId.delete(id);
      }
    }
    ordered.push(...byId.values());
    return ordered;
  }, [sortedProviders, dropOrder]);

  useEffect(
    () => () => {
      if (highlightTimerRef.current) {
        window.clearTimeout(highlightTimerRef.current);
      }
    },
    [],
  );

  const handleDragStart = useCallback((event: DragStartEvent) => {
    setActiveDragId(String(event.active.id));
    setActiveDragWidth(event.active.rect.current.initial?.width);
    if (highlightTimerRef.current) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    setDropHighlightId(null);
  }, []);

  const handleDragCancel = useCallback(() => {
    setActiveDragId(null);
    setActiveDragWidth(undefined);
  }, []);

  const handleListDragEnd = useCallback(
    (event: DragEndEvent) => {
      setActiveDragId(null);
      setActiveDragWidth(undefined);

      if (event.over && event.active.id !== event.over.id) {
        const oldIndex = sortedProviders.findIndex(
          (provider) => provider.id === event.active.id,
        );
        const newIndex = sortedProviders.findIndex(
          (provider) => provider.id === event.over!.id,
        );
        if (oldIndex !== -1 && newIndex !== -1) {
          const nextIds = arrayMove(sortedProviders, oldIndex, newIndex).map(
            (provider) => provider.id,
          );
          flushSync(() => setDropOrder(nextIds));
        }
      }

      void handleDragEnd(event).finally(() => {
        // 缓存（写库 + 回查）落定后再交还数据源的顺序；失败回滚时也会走到这里
        setDropOrder(null);
      });

      if (event.over && event.active.id !== event.over.id) {
        const droppedId = String(event.active.id);
        // 落位后再点亮高亮，否则高亮跟着浮层一起飞
        highlightTimerRef.current = window.setTimeout(() => {
          setDropHighlightId(droppedId);
          highlightTimerRef.current = window.setTimeout(() => {
            setDropHighlightId(null);
            highlightTimerRef.current = null;
          }, 1200);
        }, 220);
      }
    },
    [handleDragEnd, sortedProviders],
  );

  const { data: opencodeLiveIds, isPending: isOpencodeLiveIdsPending } =
    useQuery({
      queryKey: ["opencodeLiveProviderIds"],
      queryFn: () => providersApi.getOpenCodeLiveProviderIds(),
      // 远端目标：live ID 集来自 get_remote_providers 返回（remoteLiveIds prop），
      // 不跑本机查询（per-target 独立，本机查询会读到错误数据）。
      enabled: appId === "opencode" && !remoteTargetId,
    });
  const { data: openclawLiveIds, isPending: isOpenclawLiveIdsPending } =
    useOpenClawLiveProviderIds(appId === "openclaw" && !remoteTargetId);
  const { data: hermesLiveIds, isPending: isHermesLiveIdsPending } =
    useHermesLiveProviderIds(appId === "hermes" && !remoteTargetId);
  const { data: hermesModelConfig } = useHermesModelConfig(
    appId === "hermes" && !remoteTargetId,
  );
  const { data: openclawDefaultModel } = useOpenClawDefaultModel(
    appId === "openclaw" && !remoteTargetId,
  );
  const isOpenCode = appId === "opencode";
  const { data: currentOmoId } = useCurrentOmoProviderId(isOpenCode);
  const { data: currentOmoSlimId } = useCurrentOmoSlimProviderId(isOpenCode);
  const {
    data: piCurrentState,
    isSuccess: isPiCurrentStateSuccess,
    isPending: isPiCurrentStatePending,
    isError: isPiCurrentStateError,
    error: piCurrentStateError,
  } = usePiCurrentState(appId === "pi");
  const isPiStateReady = appId !== "pi" || isPiCurrentStateSuccess;
  // 累加式应用要等 live 里有哪些供应商读回来（成功或失败）才知道卡片该进哪个分区；
  // 在那之前按加载中画骨架，不然卡片先全落进「可添加」，读回来再整体搬到「已添加」。
  // 一张卡都没有时不用等，直接出空状态
  const isLiveMembershipPending =
    (appId === "opencode" && isOpencodeLiveIdsPending) ||
    (appId === "openclaw" && isOpenclawLiveIdsPending) ||
    (appId === "hermes" && isHermesLiveIdsPending) ||
    (appId === "pi" && isPiCurrentStatePending);

  const isInConfig = useCallback(
    (provider: Provider): boolean => {
      // 远端目标：additive 应用的 live ID 集来自远端视图（remoteLiveIds），
      // 不读本机 live 查询（那些在远端下被 enabled:false 关掉了）。
      const liveIds = remoteTargetId ? (remoteLiveIds ?? []) : undefined;
      switch (appId) {
        case "mcode":
          return provider.meta?.liveConfigManaged === true;
        case "opencode":
          return (liveIds ?? opencodeLiveIds)?.includes(provider.id) ?? false;
        case "openclaw":
          return (liveIds ?? openclawLiveIds)?.includes(provider.id) ?? false;
        case "hermes":
          return (liveIds ?? hermesLiveIds)?.includes(provider.id) ?? false;
        case "pi":
          return isPiStateReady
            ? (piCurrentState?.enabledProviderIds.includes(provider.id) ??
                false)
            : false;
        default:
          return true;
      }
    },
    [
      appId,
      remoteTargetId,
      remoteLiveIds,
      opencodeLiveIds,
      openclawLiveIds,
      hermesLiveIds,
      isPiStateReady,
      piCurrentState,
    ],
  );

  const handleTest = useCallback(
    (provider: Provider) => {
      checkProvider(provider.id, provider.name);
    },
    [checkProvider],
  );

  const queryClient = useQueryClient();
  const importMutation = useMutation({
    mutationFn: async (): Promise<boolean> => {
      if (appId === "opencode") {
        return (await providersApi.importOpenCodeFromLive()) > 0;
      }
      if (appId === "openclaw") {
        return (await providersApi.importOpenClawFromLive()) > 0;
      }
      if (appId === "hermes") {
        return (await providersApi.importHermesFromLive()) > 0;
      }
      if (appId === "claude-desktop") {
        return (await providersApi.importClaudeDesktopFromClaude()) > 0;
      }
      return providersApi.importDefault(appId);
    },
    onSuccess: (imported) => {
      if (imported) {
        queryClient.invalidateQueries({ queryKey: ["providers", appId] });
        if (appId === "claude-desktop") {
          queryClient.invalidateQueries({ queryKey: ["claudeDesktopStatus"] });
        }
        toast.success(t("provider.importCurrentDescription"));
      } else {
        toast.info(t("provider.noProviders"));
      }
    },
    onError: (error: unknown) => {
      // Tauri invoke 的 reject 值是后端序列化出的纯字符串而非 Error 对象，
      // 取 .message 只会得到 undefined（空 toast）。
      toast.error(extractErrorMessage(error) || t("settings.importFailed"));
      // 导入失败前也可能已产生需要上屏的副作用：GrokBuild 官方登录态下点
      // 导入，命令层会先补种官方条目、随后才因 live 不可导入而报错。
      queryClient.invalidateQueries({ queryKey: ["providers", appId] });
    },
  });

  const [searchTerm, setSearchTerm] = useState("");
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;

      const key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && key === "f") {
        // 正在输入框/可编辑区域中时不抢占 Ctrl+F（例如添加供应商表单里
        // ProviderPresetSelector 的搜索框），避免与其同名快捷键冲突。
        if (isTextEditableTarget(document.activeElement)) return;
        event.preventDefault();
        setIsSearchOpen(true);
        return;
      }

      if (key === "escape") {
        setIsSearchOpen(false);
      }
    };

    globalThis.addEventListener("keydown", handleKeyDown);
    return () => globalThis.removeEventListener("keydown", handleKeyDown);
  }, []);

  useEffect(() => {
    if (isSearchOpen) {
      const frame = requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [isSearchOpen]);

  const filteredProviders = useMemo(() => {
    const keyword = searchTerm.trim().toLowerCase();
    if (!keyword) return orderedProviders;
    return orderedProviders.filter((provider) => {
      const fields = [provider.name, provider.notes, provider.websiteUrl];
      return fields.some((field) =>
        field?.toString().toLowerCase().includes(keyword),
      );
    });
  }, [searchTerm, orderedProviders]);

  const sections = useMemo<ProviderSection[]>(() => {
    if (switchMode) {
      // 队列按没过滤的全部供应商剔掉已不存在的 id：序号和上下移要按完整队列算，
      // 搜索只决定画哪些卡
      const known = new Set(sortedProviders.map((p) => p.id));
      return buildSwitchSections({
        ...switchMode,
        app: appId,
        t,
        providers: filteredProviders,
        queue: switchMode.queue.filter((id) => known.has(id)),
      });
    }
    if (appId === "claude-desktop") {
      return buildDesktopSections({
        t,
        providers: filteredProviders,
        currentId: currentProviderId,
        onSwitch,
      });
    }
    const defaultPrimary = openclawDefaultModel?.primary ?? "";
    const slash = defaultPrimary.indexOf("/");
    return buildAdditiveSections({
      app: appId,
      t,
      providers: filteredProviders,
      isInConfig,
      currentOmoId,
      currentOmoSlimId,
      openclawDefault:
        appId === "openclaw" && slash > 0
          ? {
              providerId: defaultPrimary.slice(0, slash),
              model: defaultPrimary.slice(slash + 1),
            }
          : null,
      openclawModels: (provider) => {
        const config = provider.settingsConfig as OpenClawProviderConfig;
        if (!Array.isArray(config?.models)) return [];
        return config.models
          .filter((model) => typeof model.id === "string" && model.id.trim())
          .map((model) => ({ id: model.id, name: model.name }));
      },
      hermesCurrentId: hermesModelConfig?.provider ?? null,
      isHermesManaged: (provider) =>
        isHermesReadOnlyProvider(provider.settingsConfig),
      piStateUnavailable: appId === "pi" && !isPiStateReady,
      actions: {
        add: onSwitch,
        remove: (provider) =>
          onRemoveFromConfig
            ? onRemoveFromConfig(provider)
            : onDelete(provider),
        disableOmo: (provider) =>
          provider.category === "omo-slim"
            ? onDisableOmoSlim?.()
            : onDisableOmo?.(),
        setDefault: (provider, modelId) => onSetAsDefault?.(provider, modelId),
      },
    });
  }, [
    switchMode,
    appId,
    t,
    sortedProviders,
    filteredProviders,
    currentProviderId,
    onSwitch,
    openclawDefaultModel?.primary,
    isInConfig,
    currentOmoId,
    currentOmoSlimId,
    hermesModelConfig?.provider,
    isPiStateReady,
    onRemoveFromConfig,
    onDelete,
    onDisableOmo,
    onDisableOmoSlim,
    onSetAsDefault,
  ]);

  const piStateError =
    appId === "pi" && isPiCurrentStateError
      ? extractErrorMessage(piCurrentStateError)
      : "";
  const piStateErrorNotice =
    appId === "pi" && isPiCurrentStateError ? (
      <Notice
        tone="warning"
        title={t("pi.current.readFailed", {
          defaultValue: "无法读取 Pi 当前配置",
        })}
      >
        {t("pi.current.stateUnavailableHint")}
        {piStateError ? ` ${piStateError}` : ""}
      </Notice>
    ) : null;

  if (isLoading || (isLiveMembershipPending && sortedProviders.length > 0)) {
    return (
      <div className="space-y-2">
        {[0, 1, 2].map((index) => (
          <div
            key={index}
            className="h-[60px] w-full rounded-panel border border-dashed border-border bg-subtle"
          />
        ))}
      </div>
    );
  }

  if (sortedProviders.length === 0) {
    return (
      <div className="space-y-4">
        {piStateErrorNotice}
        <ProviderEmptyState
          appId={appId}
          onCreate={appId === "pi" ? undefined : onCreate}
          onImport={
            appId === "pi" || appId === "mcode"
              ? undefined
              : () => importMutation.mutate()
          }
          // 远端目标：导入语义是读本机 live 配置，远端下会读到错误数据，置灰。
          importDisabled={Boolean(remoteTargetId)}
        />
      </div>
    );
  }

  // 「当前」只用来决定额度自动刷新：Pi 没有当前项，OMO / Hermes 各看自己的当前项
  const isCurrentFor = (provider: Provider) => {
    if (appId === "pi") return false;
    if (provider.category === "omo") return provider.id === currentOmoId;
    if (provider.category === "omo-slim")
      return provider.id === currentOmoSlimId;
    if (appId === "hermes") return provider.id === hermesModelConfig?.provider;
    return provider.id === currentProviderId;
  };

  /** 卡片的全部渲染参数：列表里和拖拽浮层里共用同一份，浮层才不会画歪。 */
  const cardPropsFor = (
    provider: Provider,
    presentation: CardPresentation,
  ) => ({
    provider,
    appId,
    presentation,
    isCurrent: isCurrentFor(provider),
    isInConfig: isInConfig(provider),
    onEdit,
    onDelete,
    onDuplicate,
    onConfigureUsage: onConfigureUsage
      ? (item: Provider) => onConfigureUsage(item)
      : () => undefined,
    onOpenWebsite,
    onOpenTerminal,
    onTest: handleTest,
    isTesting: isChecking(provider.id),
    remoteTargetId,
    remoteContainerId,
  });

  const renderCard = (provider: Provider, presentation: CardPresentation) => (
    <SortableProviderCard
      key={provider.id}
      {...cardPropsFor(provider, presentation)}
      highlighted={dropHighlightId === provider.id}
    />
  );

  const activeDragItem = activeDragId
    ? sections
        .flatMap((section) => section.items)
        .find((item) => item.provider.id === activeDragId)
    : undefined;

  // 卡片列表铺满主区域，和页头同宽
  return (
    <div className="space-y-4">
      {piStateErrorNotice}
      <AnimatePresence>
        {isSearchOpen && (
          <motion.div
            key="provider-search"
            initial={{ opacity: 0, y: -8, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -8, scale: 0.98 }}
            transition={{ duration: 0.18, ease: "easeOut" }}
            className="fixed end-6 top-[6.5rem] z-40 w-[min(90vw,26rem)]"
          >
            <div className="space-y-3 rounded-panel border border-border bg-surface p-4 shadow-v7-lg">
              <div className="relative flex items-center gap-2">
                <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-3" />
                <Input
                  ref={searchInputRef}
                  value={searchTerm}
                  onChange={(event) => setSearchTerm(event.target.value)}
                  placeholder={t("provider.searchPlaceholder", {
                    defaultValue: "Search name, notes, or URL...",
                  })}
                  aria-label={t("provider.searchAriaLabel", {
                    defaultValue: "Search providers",
                  })}
                  className="pe-16 ps-9"
                />
                {searchTerm && (
                  <Button
                    variant="quiet"
                    size="compact"
                    className="absolute end-11 top-1/2 -translate-y-1/2"
                    onClick={() => setSearchTerm("")}
                  >
                    {t("common.clear", { defaultValue: "Clear" })}
                  </Button>
                )}
                <Button
                  variant="quiet"
                  size="icon-compact"
                  className="ms-auto"
                  onClick={() => setIsSearchOpen(false)}
                  aria-label={t("provider.searchCloseAriaLabel", {
                    defaultValue: "Close provider search",
                  })}
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-fg-3">
                <span>
                  {t("provider.searchScopeHint", {
                    defaultValue: "Matches provider name, notes, and URL.",
                  })}
                </span>
                <span>
                  {t("provider.searchCloseHint", {
                    defaultValue: "Press Esc to close",
                  })}
                </span>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {filteredProviders.length === 0 ? (
        <div className="rounded-panel border border-dashed border-border px-6 py-8 text-center text-body text-fg-2">
          {t("provider.noSearchResults", {
            defaultValue: "No providers match your search.",
          })}
        </div>
      ) : (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragStart={handleDragStart}
          onDragEnd={handleListDragEnd}
          onDragCancel={handleDragCancel}
        >
          {sections.map((section) => (
            <section key={section.key} className="space-y-2">
              {section.title && (
                <div className="flex items-center gap-1 pt-1 text-caption font-semibold text-fg-2">
                  <h2 className="m-0 text-caption font-semibold">
                    {section.title}
                  </h2>
                  {section.help && (
                    <HelpTip title={section.help.title}>
                      {section.help.body}
                    </HelpTip>
                  )}
                </div>
              )}
              {section.items.length === 0 && section.emptyText ? (
                <div className="rounded-panel border border-dashed border-border px-4 py-3 text-caption text-fg-3">
                  {section.emptyText}
                </div>
              ) : (
                <SortableContext
                  items={section.items.map((item) => item.provider.id)}
                  strategy={verticalListSortingStrategy}
                >
                  <div className="space-y-2">
                    {section.items.map((item) =>
                      renderCard(item.provider, item.presentation),
                    )}
                  </div>
                </SortableContext>
              )}
            </section>
          ))}

          <DragOverlay
            dropAnimation={{
              duration: 200,
              easing: "cubic-bezier(0.22, 1, 0.36, 1)",
            }}
          >
            {activeDragItem ? (
              <div
                style={activeDragWidth ? { width: activeDragWidth } : undefined}
              >
                <ProviderCard
                  {...cardPropsFor(
                    activeDragItem.provider,
                    activeDragItem.presentation,
                  )}
                  dragHandleProps={{
                    attributes: {} as DraggableAttributes,
                    listeners: {},
                    isDragging: true,
                  }}
                />
              </div>
            ) : null}
          </DragOverlay>
        </DndContext>
      )}
    </div>
  );
}

interface SortableProviderCardProps {
  provider: Provider;
  appId: AppId;
  presentation: CardPresentation;
  isCurrent: boolean;
  /** 刚拖拽落位：短暂高亮，告诉用户落点 */
  highlighted?: boolean;
  isInConfig: boolean;
  onEdit: (provider: Provider) => void;
  onDelete: (provider: Provider) => void;
  onDuplicate: (provider: Provider) => void;
  onConfigureUsage: (provider: Provider) => void;
  onOpenWebsite: (url: string) => void;
  onOpenTerminal?: (provider: Provider) => void;
  onTest?: (provider: Provider) => void;
  isTesting: boolean;
  remoteTargetId?: string;
  remoteContainerId?: string;
}

function SortableProviderCard(props: SortableProviderCardProps) {
  const {
    setNodeRef,
    attributes,
    listeners,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: props.provider.id });

  // 松手这一帧：dnd-kit 会把拖拽时的 transform 拿掉，若同时还带着 200ms 过渡，
  // 它会先从拖拽位置滑回去再落到新格子（向上拖时看起来就是「跳一下」）。
  // 落位这一帧直接给最终位置、不给过渡，浮层再负责落位动画。
  const wasDraggingRef = useRef(false);
  const justDropped = wasDraggingRef.current && !isDragging;
  wasDraggingRef.current = isDragging;

  const style: CSSProperties = {
    transform: justDropped ? undefined : CSS.Transform.toString(transform),
    transition: justDropped ? undefined : transition,
    // 拖拽期间真正的卡画在 DragOverlay 里，列表这一格只留空位
    opacity: isDragging ? 0 : undefined,
  };

  return (
    <div ref={setNodeRef} style={style}>
      <ProviderCard
        {...props}
        dragHandleProps={{ attributes, listeners, isDragging }}
      />
    </div>
  );
}

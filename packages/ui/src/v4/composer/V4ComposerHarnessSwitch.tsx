import { memo, useCallback, useState, type ReactNode } from "react";
import { BotIcon, ChevronDownIcon } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from "@/components/ui/dropdown-menu.js";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  useAgentHarnessList,
  type AgentHarnessListEntry,
  type AgentHarnessListStatus,
} from "@/v4/composer/useAgentHarnessList.js";

/**
 * Composer 的「智能体」切换器：新建任务时选择把会话交给 ZCode 本体还是某个外部
 * Agent Harness（经 ACP 接入，见 server 的 agent-harness 模块）。
 *
 * 数据面是 useAgentHarnessList（GET /api/agent-harness）：服务端未装配 harness 时
 * status 为 unavailable 且未选中任何 harness，本组件返回 null——ZCode 界面零变化。
 * 会话创建后 harness 固定（selectable=false），此时只渲染不可点的徽标。
 */

/** RadioGroup 里代表 ZCode 本体的哨兵值；对外 onSelect 仍以 null 表达。 */
const ZCODE_RADIO_VALUE = "";

/** Composer 共享下来的列表状态（useAgentHarnessList 返回值）；组件不再自己请求。 */
export interface V4ComposerHarnessListState {
  status: AgentHarnessListStatus;
  harnesses: AgentHarnessListEntry[];
  refresh: () => void;
}

export interface V4ComposerHarnessSwitchProps {
  /** 当前选中的 harness id；null = ZCode 本体。 */
  selectedHarnessId: string | null;
  /** false = 会话已创建、harness 已固定；只渲染徽标，不再提供下拉。 */
  selectable: boolean;
  disabled?: boolean;
  onSelect: (harnessId: string | null) => void;
  /**
   * 宿主已持有列表状态时传入（同一 Composer 只发一份请求）；缺省时组件内部
   * 自己请求（旧路径，向后兼容独立挂载场景）。
   */
  list?: V4ComposerHarnessListState;
  /**
   * 所选 harness 的名称（会话创建后固定在快照 config.harness.name）：优先于列表名称显示，
   * 列表还在加载或不可用时也能显示正确的名字而不是 id。
   */
  selectedHarnessName?: string;
}

function HarnessTriggerLabel({
  selectedHarnessId,
  selectedName,
  harnesses,
  unavailable,
  zcodeLabel,
  unavailableLabel,
}: {
  selectedHarnessId: string | null;
  selectedName: string | undefined;
  harnesses: { id: string; name: string }[];
  /** 列表确认所选 harness 已不可用（被禁用/删除，或列表取不到）；加载期不标注。 */
  unavailable: boolean;
  zcodeLabel: string;
  unavailableLabel: string;
}): ReactNode {
  if (selectedHarnessId === null) {
    return (
      <span className="inline">
        <BotIcon className="mr-1 inline size-4 align-[-0.15em]" />
        {zcodeLabel}
      </span>
    );
  }
  const selected = harnesses.find((harness) => harness.id === selectedHarnessId);
  return (
    <span className="inline items-center gap-1">
      <BotIcon className="mr-1 inline size-4 align-[-0.15em]" />
      {selected?.name ?? selectedName ?? selectedHarnessId}
      {/* 必须显式标注，避免误以为仍在该 agent 执行。 */}
      {unavailable && <span className="text-ui-sm text-warning">{unavailableLabel}</span>}
    </span>
  );
}

function V4ComposerHarnessSwitchImpl({
  selectedHarnessId,
  selectedHarnessName,
  selectable,
  disabled = false,
  onSelect,
  list,
}: V4ComposerHarnessSwitchProps) {
  const { intl } = useZCodeIntl();
  const [open, setOpen] = useState(false);
  // 宿主共享列表优先；未传时保留组件自取的旧路径（独立挂载场景）。
  const ownList = useAgentHarnessList({ enabled: list === undefined });
  const { status, harnesses, refresh } = list ?? ownList;
  const zcodeLabel = intl.formatMessage({ id: "chat.toolbar.agent.zcode" });
  const unavailableLabel = intl.formatMessage({ id: "chat.toolbar.agent.unavailable" });

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) refresh();
      setOpen(nextOpen);
    },
    [refresh],
  );
  const handleValueChange = useCallback(
    (value: string) => {
      setOpen(false);
      onSelect(value === ZCODE_RADIO_VALUE ? null : value);
    },
    [onSelect],
  );

  // 当前是 ZCode 且列表不可用（服务端没装配 harness，或还没加载完）：不渲染，ZCode 界面零变化。
  // 已选 harness 时无论如何都渲染，选中项不在列表里由标签标注「不可用」。
  if (selectedHarnessId === null && status !== "ready") return null;
  // 只有列表确认了才标注「不可用」：列表确认取不到，或就绪但没有这一项；加载期不标注。
  const selectionUnavailable =
    status === "unavailable" ||
    (status === "ready" && !harnesses.some((item) => item.id === selectedHarnessId));

  if (!selectable) {
    // 会话创建后 harness 固定：只显示徽标。
    return (
      <span
        data-testid="v4-composer-agent-switch"
        title={intl.formatMessage({ id: "chat.toolbar.agent.fixedAfterCreate" })}
        className="flex h-7 min-w-0 items-center gap-1 rounded-lg px-2 text-ui-base text-foreground-subtle"
      >
        <HarnessTriggerLabel
          selectedHarnessId={selectedHarnessId}
          selectedName={selectedHarnessName}
          harnesses={harnesses}
          unavailable={selectionUnavailable}
          zcodeLabel={zcodeLabel}
          unavailableLabel={unavailableLabel}
        />
      </span>
    );
  }

  return (
    <DropdownMenu open={open} onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          disabled={disabled}
          data-testid="v4-composer-agent-switch"
          aria-haspopup="menu"
          aria-label={intl.formatMessage({ id: "chat.toolbar.agent.label" })}
          className={cn("h-7 gap-1 rounded-lg px-2 text-ui-base")}
        >
          <HarnessTriggerLabel
            selectedHarnessId={selectedHarnessId}
            selectedName={selectedHarnessName}
            harnesses={harnesses}
            unavailable={selectionUnavailable}
            zcodeLabel={zcodeLabel}
            unavailableLabel={unavailableLabel}
          />
          <ChevronDownIcon className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" sideOffset={4} className="w-64">
        <DropdownMenuRadioGroup
          value={selectedHarnessId ?? ZCODE_RADIO_VALUE}
          onValueChange={handleValueChange}
        >
          <DropdownMenuRadioItem
            value={ZCODE_RADIO_VALUE}
            className="min-h-13 items-start gap-3 py-2"
          >
            <BotIcon className="mt-0.5 size-4.5 shrink-0" />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span>{zcodeLabel}</span>
            </span>
          </DropdownMenuRadioItem>
          {harnesses.map((harness) => (
            <DropdownMenuRadioItem
              key={harness.id}
              value={harness.id}
              className="min-h-13 items-start gap-3 py-2"
            >
              <BotIcon className="mt-0.5 size-4.5 shrink-0" />
              <span className="flex min-w-0 flex-col gap-0.5">
                <span>{harness.name}</span>
                <span className="text-ui-sm text-foreground-subtle">{harness.id}</span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <div className="px-2 py-1.5 text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "chat.toolbar.agent.managedInSettings" })}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export const V4ComposerHarnessSwitch = memo(V4ComposerHarnessSwitchImpl);

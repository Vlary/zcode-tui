/**
 * V4HarnessOptionsMenu — harness 会话的选项菜单（模型 / 推理档位 / 速度 / 模式等）。
 *
 * 数据面是快照 config.harness.options（server 经 ACP session/new|load|set_config_option
 * 与 config_option_update 投影）；切换经 onSelect(configId, value) 由 SessionPane 发
 * setHarnessConfigOption（CAS）。菜单原语与 V4ComposerHarnessSwitch 同款（Radix
 * DropdownMenu）；select 项每值一行 menuitemradio（当前值 aria-checked），boolean 项
 * 渲染为开关行。提交中（pending 非空）禁用菜单项，避免并发错位。
 */
import { memo, useCallback, useState } from "react";
import { ChevronDownIcon, SlidersHorizontalIcon } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu.js";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { HarnessConfigOption } from "@zcode/shared/zcode-protocol-v4";
import {
  groupHarnessOptions,
  renderableHarnessOptions,
  shouldRenderHarnessOptions,
} from "@/v4/composer/harnessOptionGroups.js";

export interface V4HarnessOptionsMenuProps {
  /** 快照 config.harness.options（server 归一化后）。 */
  options: readonly HarnessConfigOption[];
  /** 当前模型名（config.model）；占位值 "harness" 时按钮退回「选项」文案。 */
  currentModelName: string | null;
  disabled?: boolean;
  onSelect: (configId: string, value: string | boolean) => void;
}

function V4HarnessOptionsMenuImpl({
  options,
  currentModelName,
  disabled = false,
  onSelect,
}: V4HarnessOptionsMenuProps) {
  const { intl } = useZCodeIntl();
  const [open, setOpen] = useState(false);
  // 本次菜单打开期间已提交的 configId：菜单项禁用（防双击并发错位）；重新打开时重置
  //（命令 settle 的 ACK 不回传到菜单，用「一次打开一次提交」的保守口径）。
  const [submittedConfigIds, setSubmittedConfigIds] = useState<ReadonlySet<string>>(new Set());
  const groups = shouldRenderHarnessOptions(options)
    ? groupHarnessOptions(renderableHarnessOptions(options))
    : [];
  const buttonLabel =
    currentModelName !== null && currentModelName !== "" && currentModelName !== "harness"
      ? currentModelName
      : intl.formatMessage({ id: "chat.harness.options.button" });

  const handleSelect = useCallback(
    (configId: string, value: string) => {
      const option = renderableHarnessOptions(options).find((entry) => entry.id === configId);
      if (option === undefined) return;
      const nextValue = option.type === "boolean" ? value !== "false" : value;
      // Radix 对已选中项同样触发 onValueChange：同值不重复提交。
      if (option.currentValue === nextValue) return;
      setSubmittedConfigIds((current) => new Set(current).add(configId));
      onSelect(configId, nextValue);
    },
    [onSelect, options],
  );

  // 无可渲染选项不渲染（判断在所有 hooks 之后——rules-of-hooks）。
  if (groups.length === 0) return null;
  return (
    <DropdownMenu
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) setSubmittedConfigIds(new Set());
        setOpen(nextOpen);
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          disabled={disabled}
          data-testid="v4-composer-harness-options"
          aria-haspopup="menu"
          aria-label={intl.formatMessage({ id: "chat.harness.options.button" })}
          className={cn("h-7 min-w-0 gap-1 rounded-lg px-2 text-ui-base")}
        >
          <SlidersHorizontalIcon className="mr-1 inline size-4 shrink-0 align-[-0.15em]" />
          <span className="min-w-0 truncate">{buttonLabel}</span>
          <ChevronDownIcon className="size-3.5 shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" sideOffset={4} className="max-h-96 w-64 overflow-y-auto">
        {groups.map((group) => (
          <div key={`${group.category}:${group.labelKey}`}>
            <div className="px-2 pt-2 pb-1 text-ui-sm font-medium text-foreground-subtle">
              {intl.formatMessage({ id: group.labelKey })}
              {group.labelKey === "chat.harness.options.group.other" && group.category !== "" ? (
                <span className="ml-1 text-foreground-subtlest">({group.category})</span>
              ) : null}
            </div>
            {group.options.map((option) => {
              const pending = submittedConfigIds.has(option.id);
              if (option.type === "boolean") {
                const checked = option.currentValue === true;
                return (
                  <DropdownMenuItem
                    key={option.id}
                    disabled={disabled || pending}
                    role="menuitemcheckbox"
                    aria-checked={checked}
                    data-testid={`v4-composer-harness-option-${option.id}`}
                    onSelect={() => handleSelect(option.id, String(!checked))}
                    className="min-h-9 items-center gap-2"
                  >
                    <span className="min-w-0 flex-1 truncate">{option.name}</span>
                    <span className="text-ui-sm text-foreground-subtle">
                      {intl.formatMessage({
                        id: checked ? "chat.harness.options.on" : "chat.harness.options.off",
                      })}
                    </span>
                  </DropdownMenuItem>
                );
              }
              // select 分支：currentValue 兜底为空串（Radix RadioGroup 的 value 是 string）。
              const currentValue =
                typeof option.currentValue === "string" ? option.currentValue : "";
              return (
                <DropdownMenuRadioGroup
                  key={option.id}
                  value={currentValue}
                  onValueChange={(value) => handleSelect(option.id, value)}
                >
                  {(option.options ?? []).map((entry) => (
                    <DropdownMenuRadioItem
                      key={entry.value}
                      value={entry.value}
                      disabled={disabled || pending}
                      aria-checked={entry.value === currentValue}
                      data-testid={`v4-composer-harness-option-${option.id}-${entry.value}`}
                      className="min-h-9 items-center gap-2"
                    >
                      <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              );
            })}
          </div>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export const V4HarnessOptionsMenu = memo(V4HarnessOptionsMenuImpl);

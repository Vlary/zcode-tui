import { useCallback, useEffect, useState, type ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { startUserAction } from "@/lib/userActionTelemetry.js";
import {
  agentHarnessErrorMeta,
  type AgentHarnessTestResult,
  type AgentHarnessUpsertBody,
  isValidAgentHarnessId,
  parseAgentHarnessEnvLines,
  revealAgentHarness,
  testAgentHarness,
  upsertAgentHarness,
} from "@/settings/agentHarnessAdmin.js";
import {
  HARNESS_PRESETS,
  harnessPresetHintKey,
  matchHarnessPreset,
} from "@/settings/harnessLoginHints.js";
/**
 * Agent Harness 编辑器对话框（新建/编辑表单；editing: null = 新建，{ id } = 编辑
 * 该条目，打开时经 reveal 回填）。安全纪律：已保存的 env 值任何接口都读不到——
 * 编辑态经 reveal 回填 args 原文与 envKeys（键名）；已保存的键只读（移除 →
 * envRemoveKeys，可撤销），新增走 envAdd 增量提交；任何路径都不发送整体替换的
 * env 字段。编辑态不提供「用表单内容测连接」（表单里没有已保存的 env 值，测出的
 * 失败有误导性）。
 */
/** 打开对话框 / 切新建时的空表单（启用默认开）。 */
const EMPTY_FORM = { id: "", name: "", command: "", argsText: "", enabled: true, envText: "" };
/**
 * 预设按钮的数据在 harnessLoginHints.ts（HARNESS_PRESETS，单一数据源：登录提示的
 * 命令行匹配与应用预设共用同一张表）。env 区域不受预设影响。
 */
/**
 * 参数 Textarea → args 数组：每行一个参数，按原样保留（不裁剪首尾空白——参数本身可能
 * 以空白开头或结尾，回填再保存不应失真），只丢掉纯空白的行与行尾的回车符。
 * 含换行的参数无法用这种输入方式表达（既有局限）。
 */
function parseArgsLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.trim() !== "");
}
/** env 文本（新增变量）→ 行内校验 + 增量提交形状：空文本 = 不带 envAdd。 */
function parseEnvAdd(text: string) {
  const parsed =
    text.trim() === "" ? { ok: true as const, env: {} } : parseAgentHarnessEnvLines(text);
  const envAdd = parsed.ok && Object.keys(parsed.env).length > 0 ? parsed.env : undefined;
  return { parsed, envAdd };
}
/** 编辑器内的埋点入口（featureId 固定，trigger 均为 button）。 */
function traceEditorAction(action: "upsert" | "test_connection") {
  return startUserAction({ featureId: "settings.agentHarness", action, trigger: "button" });
}
/** 测试连接结果（列表行与编辑器共用）：成功一行摘要，失败等宽原文可选中；role="status"。 */
export function AgentHarnessTestResultView({
  result,
  testId,
}: {
  result: AgentHarnessTestResult;
  testId?: string;
}) {
  const { intl } = useZCodeIntl();
  const loginHint =
    result.ok && result.authMethods.length > 0 ? (
      <div className="space-y-0.5 break-words" data-testid="agent-harness-auth-methods">
        {result.authMethods.map((method, methodIndex) => (
          <div key={`${methodIndex}-${method.name}`}>
            {method.description !== undefined
              ? intl.formatMessage(
                  { id: "settings.agentHarness.loginMethod" },
                  { name: method.name, description: method.description },
                )
              : intl.formatMessage(
                  { id: "settings.agentHarness.loginMethod.nameOnly" },
                  { name: method.name },
                )}
          </div>
        ))}
      </div>
    ) : null;
  const content = result.ok ? (
    <span>
      {intl.formatMessage(
        { id: "settings.agentHarness.testOk" },
        {
          agentPart: result.agentInfo
            ? ` · ${result.agentInfo.name} ${result.agentInfo.version}`
            : "",
          protocolVersion: result.protocolVersion === null ? "-" : String(result.protocolVersion),
          durationMs: String(result.durationMs),
        },
      )}
    </span>
  ) : (
    <code className="block whitespace-pre-wrap break-all rounded-md bg-surface px-2 py-1 font-mono select-all">
      {intl.formatMessage({ id: "settings.agentHarness.testFail" }, { message: result.error })}
    </code>
  );
  return (
    <div
      role="status"
      data-testid={testId}
      className="space-y-1 text-ui-base text-foreground-subtle"
    >
      {content}
      {loginHint}
    </div>
  );
}
function EditorField({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: string;
  children: ReactNode;
}) {
  // 行内说明：error 优先于 hint（同一时刻只显示一条）。
  const note = error ?? hint;
  return (
    <div className="space-y-1.5">
      <label className="block text-ui-base font-medium text-foreground-subtle">{label}</label>
      {children}
      {note !== undefined ? (
        <div
          className={
            error !== undefined
              ? "text-ui-base text-destructive"
              : "text-ui-base text-foreground-subtle"
          }
        >
          {note}
        </div>
      ) : null}
    </div>
  );
}
export function AgentHarnessEditorDialog({
  open,
  onOpenChange,
  editing,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editing: { id: string } | null;
  onSaved: (requiresRestart: boolean) => void;
}) {
  const { intl } = useZCodeIntl();
  const isCreate = editing === null;
  const [form, setForm] = useState(EMPTY_FORM);
  const [envTouched, setEnvTouched] = useState(false);
  // 编辑态：reveal 回填的已保存键名（值不可见）与待删除集合（提交为 envRemoveKeys；再点恢复）。
  const [savedEnvKeys, setSavedEnvKeys] = useState<string[]>([]);
  const [removedKeys, setRemovedKeys] = useState<ReadonlySet<string>>(new Set());
  const [revealing, setRevealing] = useState(false);
  const [submitError, setSubmitError] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<AgentHarnessTestResult | undefined>(undefined);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setSubmitError(undefined);
    setTestResult(undefined);
    setRemovedKeys(new Set());
    setEnvTouched(false);
    setRevealing(editing !== null);
    if (editing === null) {
      setForm(EMPTY_FORM);
      setSavedEnvKeys([]);
      return;
    }
    void (async () => {
      try {
        const revealed = await revealAgentHarness(editing.id);
        if (cancelled) return;
        setForm({
          id: revealed.id,
          // 服务端 name 缺省时回填 id；显示为空 = 用户不改就保持「未显式命名」。
          name: revealed.name === revealed.id ? "" : revealed.name,
          command: revealed.command,
          argsText: revealed.args.join("\n"),
          enabled: revealed.enabled,
          envText: "",
        });
        setSavedEnvKeys(revealed.envKeys);
        setRevealing(false);
      } catch (error) {
        if (cancelled) return;
        const { status, message } = agentHarnessErrorMeta(error);
        logger.warn("[agent-harness-editor] 回填配置失败", { status, message });
        toast(
          intl.formatMessage({ id: "settings.agentHarness.error.requestFailed" }, { message }),
          { durationMs: 6000 },
        );
        onOpenChange(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, editing, onOpenChange, intl]);
  const { parsed: envParsed } = parseEnvAdd(form.envText);
  // 数据层只回行号与结构化原因，文案按界面语言渲染。
  const envError =
    envTouched && !envParsed.ok
      ? intl.formatMessage(
          { id: `settings.agentHarness.editor.envLineError.${envParsed.reason}` },
          { line: envParsed.line },
        )
      : undefined;
  const trimmedId = form.id.trim();
  const trimmedCommand = form.command.trim();
  const idInvalid = isCreate && trimmedId !== "" && !isValidAgentHarnessId(trimmedId);
  // 必填项留空：点过保存/测试后才报（envTouched 在那两处置位，语义上是「已尝试提交」），
  // 否则保存会被 handleSave 静默拦下而界面没有任何提示。
  const idRequiredError = isCreate && trimmedId === "";
  const commandRequiredError = trimmedCommand === "";
  // 登录提示按「当前表单命令行」渲染期推导（应用预设、或手填出完全相同的命令行都
  // 会命中；改掉命令提示即消失——提示与命令永远一致）。新建与编辑都显示：未登录时
  // 握手里没有登录方式的 harness（如 Claude Code 适配器），编辑态也能看到怎么登录。
  const appliedPresetId = matchHarnessPreset(trimmedCommand, parseArgsLines(form.argsText));
  const titleId = isCreate
    ? "settings.agentHarness.editor.addTitle"
    : "settings.agentHarness.editor.editTitle";
  // 渲染期专用快捷 format（只出现在 JSX 与普通渲染逻辑里，不进 hook deps）。
  const format = (id: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id }, values);
  const applyPreset = (preset: (typeof HARNESS_PRESETS)[number]) => {
    setForm({
      ...form,
      id: preset.id,
      name: preset.name,
      command: preset.command,
      argsText: preset.args.join("\n"),
    });
  };
  // Set.delete 返回是否真的删了：删成功即保持移除态，否则加回（恢复）。
  const toggleRemovedKey = (key: string) =>
    setRemovedKeys((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const handleTest = useCallback(async () => {
    setEnvTouched(true);
    const { parsed, envAdd: add } = parseEnvAdd(form.envText);
    if (trimmedCommand === "" || !parsed.ok) return;
    const trace = traceEditorAction("test_connection");
    setTesting(true);
    try {
      // 新建态用表单当前内容测（不落配置）；envAdd 为空则省略。
      const result = await testAgentHarness({
        command: trimmedCommand,
        args: parseArgsLines(form.argsText),
        ...(add ? { env: add } : {}),
      });
      setTestResult(result);
      if (result.ok) trace.complete({ resultSource: "platform_result" });
      else trace.fail({ failureStage: "agent_harness_test" });
    } catch (error) {
      const { status, message } = agentHarnessErrorMeta(error);
      logger.warn("[agent-harness-editor] 测试连接失败", { status, message });
      setTestResult({ ok: false, durationMs: 0, error: message });
      trace.fail({ failureStage: "agent_harness_test" });
    } finally {
      setTesting(false);
    }
  }, [trimmedCommand, form.envText, form.argsText]);
  const handleSave = useCallback(async () => {
    setEnvTouched(true);
    // 前端校验不通过就不提交（行内错误已分别可见：id 格式、env 解析）。
    const { parsed, envAdd: add } = parseEnvAdd(form.envText);
    if (!parsed.ok || trimmedCommand === "") return;
    if (isCreate && !isValidAgentHarnessId(trimmedId)) return;
    const envRemoveKeys = !isCreate && removedKeys.size > 0 ? [...removedKeys] : undefined;
    const trimmedName = form.name.trim();
    const body: AgentHarnessUpsertBody = {
      id: isCreate ? trimmedId : editing.id,
      command: trimmedCommand,
      // 编辑态清空名称 = 显式清除展示名（回退显示 id）；新建态留空就是不带 name。
      ...(trimmedName !== "" ? { name: trimmedName } : isCreate ? {} : { name: "" }),
      args: parseArgsLines(form.argsText),
      enabled: form.enabled,
      ...(add ? { envAdd: add } : {}),
      ...(envRemoveKeys ? { envRemoveKeys } : {}),
    };
    const trace = traceEditorAction("upsert");
    setSaving(true);
    try {
      const response = await upsertAgentHarness(body);
      const { requiresRestart } = response;
      trace.complete({ resultSource: "platform_result", requiresRestart });
      onSaved(requiresRestart);
      onOpenChange(false);
    } catch (error) {
      const { status, message } = agentHarnessErrorMeta(error);
      logger.warn("[agent-harness-editor] 保存失败", { status, message });
      setSubmitError(message);
      trace.fail({ failureStage: "agent_harness_upsert" });
    } finally {
      setSaving(false);
    }
  }, [form, isCreate, trimmedId, trimmedCommand, removedKeys, editing, onSaved, onOpenChange]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="agent-harness-editor"
        className="max-h-[calc(100vh-6rem)] w-[min(560px,calc(100vw-2rem))] max-w-none overflow-y-auto"
      >
        <DialogHeader>
          <DialogTitle>{format(titleId)}</DialogTitle>
        </DialogHeader>
        {revealing ? (
          <div className="py-6 text-center text-ui-base text-foreground-subtle">
            {format("settings.agentHarness.editor.loading")}
          </div>
        ) : (
          <div className="space-y-4">
            {submitError !== undefined ? (
              <div
                role="alert"
                className="rounded-lg border border-destructive/30 bg-destructive/10 p-2"
              >
                <code className="block whitespace-pre-wrap break-all font-mono select-all">
                  {submitError}
                </code>
              </div>
            ) : null}
            {isCreate ? (
              <>
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="text-ui-base font-medium text-foreground-subtle">
                    {format("settings.agentHarness.editor.presets")}
                  </span>
                  <span className="text-ui-base text-foreground-subtle">
                    {format("settings.agentHarness.editor.presetsHint")}
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {HARNESS_PRESETS.map((preset) => (
                    <Button
                      key={preset.id}
                      size="sm"
                      variant="outline"
                      onClick={() => applyPreset(preset)}
                    >
                      {preset.name}
                    </Button>
                  ))}
                </div>
              </>
            ) : null}
            <EditorField
              label={format("settings.agentHarness.editor.id")}
              hint={format("settings.agentHarness.editor.idHint")}
              error={
                idInvalid
                  ? format("settings.agentHarness.editor.idInvalid")
                  : idRequiredError && envTouched
                    ? format("settings.agentHarness.editor.idRequired")
                    : undefined
              }
            >
              <Input
                data-testid="agent-harness-field-id"
                value={form.id}
                readOnly={!isCreate}
                disabled={!isCreate}
                aria-invalid={idInvalid || (idRequiredError && envTouched)}
                onChange={(event) => setForm({ ...form, id: event.currentTarget.value })}
              />
            </EditorField>
            <EditorField
              label={format("settings.agentHarness.editor.name")}
              hint={format("settings.agentHarness.editor.nameHint")}
            >
              <Input
                data-testid="agent-harness-field-name"
                value={form.name}
                onChange={(event) => setForm({ ...form, name: event.currentTarget.value })}
              />
            </EditorField>
            <EditorField
              label={format("settings.agentHarness.editor.command")}
              hint={format("settings.agentHarness.editor.commandHint")}
              error={
                commandRequiredError && envTouched
                  ? format("settings.agentHarness.editor.commandRequired")
                  : undefined
              }
            >
              <Input
                data-testid="agent-harness-field-command"
                value={form.command}
                aria-invalid={commandRequiredError && envTouched}
                onChange={(event) => setForm({ ...form, command: event.currentTarget.value })}
              />
            </EditorField>
            <EditorField
              label={format("settings.agentHarness.editor.args")}
              hint={format("settings.agentHarness.editor.argsHint")}
            >
              <Textarea
                data-testid="agent-harness-field-args"
                value={form.argsText}
                onChange={(event) => setForm({ ...form, argsText: event.currentTarget.value })}
              />
            </EditorField>
            {appliedPresetId !== null ? (
              // 预设的登录提示（按当前表单命令行匹配；新建/编辑两态同位置）。
              <div
                className="text-ui-base text-foreground-subtle"
                data-testid={`agent-harness-preset-hint-${appliedPresetId}`}
              >
                {format(harnessPresetHintKey(appliedPresetId))}
              </div>
            ) : null}
            <div className="space-y-1.5">
              <label className="block text-ui-base font-medium text-foreground-subtle">
                {format("settings.agentHarness.editor.enabled")}
              </label>
              <Switch
                data-testid="agent-harness-field-enabled"
                checked={form.enabled}
                onCheckedChange={(checked) => setForm({ ...form, enabled: checked })}
              />
            </div>
            <div className="space-y-2" data-testid="agent-harness-field-env">
              {!isCreate && savedEnvKeys.length > 0 ? (
                <>
                  <div className="text-ui-base font-medium text-foreground-subtle">
                    {format("settings.agentHarness.editor.envSavedHint")}
                  </div>
                  {savedEnvKeys.map((key) => {
                    const removed = removedKeys.has(key);
                    const labelId = removed
                      ? "settings.agentHarness.editor.envRestore"
                      : "settings.agentHarness.editor.envRemove";
                    return (
                      <div
                        key={key}
                        className={cn(
                          "flex items-center justify-between gap-2 rounded-md border border-border px-2 py-1",
                          removed && "opacity-50",
                        )}
                      >
                        <code className="min-w-0 break-all font-mono text-ui-base">
                          {format("settings.agentHarness.editor.envSaved", { key })}
                        </code>
                        <Button size="xs" variant="ghost" onClick={() => toggleRemovedKey(key)}>
                          {format(labelId)}
                        </Button>
                      </div>
                    );
                  })}
                </>
              ) : null}
              <EditorField
                label={format("settings.agentHarness.editor.envAdd")}
                hint={format("settings.agentHarness.editor.envAddHint")}
                error={envError}
              >
                <Textarea
                  data-testid="agent-harness-field-envAdd"
                  value={form.envText}
                  onBlur={() => setEnvTouched(true)}
                  onChange={(event) => setForm({ ...form, envText: event.currentTarget.value })}
                />
              </EditorField>
              {isCreate ? (
                <div className="space-y-1.5">
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid="agent-harness-editor-test"
                    disabled={testing}
                    onClick={() => void handleTest()}
                  >
                    {testing
                      ? format("settings.agentHarness.testing")
                      : format("settings.agentHarness.test")}
                  </Button>
                  {testResult !== undefined ? (
                    <AgentHarnessTestResultView
                      result={testResult}
                      testId="agent-harness-editor-test-result"
                    />
                  ) : null}
                </div>
              ) : (
                <div className="text-ui-base text-foreground-subtle">
                  {format("settings.agentHarness.editor.envEditHint")}
                </div>
              )}
            </div>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {format("settings.agentHarness.editor.cancel")}
          </Button>
          <Button
            data-testid="agent-harness-save"
            disabled={saving || revealing}
            onClick={() => void handleSave()}
          >
            {format("settings.agentHarness.editor.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

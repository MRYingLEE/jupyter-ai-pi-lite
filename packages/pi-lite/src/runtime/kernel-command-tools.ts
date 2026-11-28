import { Dialog, showDialog } from '@jupyterlab/apputils';
import type { JupyterFrontEndPlugin } from '@jupyterlab/application';
import { ITranslator, nullTranslator } from '@jupyterlab/translation';
import type { TranslationBundle } from '@jupyterlab/translation';
import { IJavaScriptKernelStartupRegistry } from '@jupyterlite/javascript-kernel';
import type { JavaScriptKernel } from '@jupyterlite/javascript-kernel';
import { IToolRegistry, parseToolInput } from '@jupyter-ai/agent-lite';

const HOST_ID = 'jupyter-ai-command-tools';
const DISCOVER_TOOL = 'discover_commands';
const EXECUTE_TOOL = 'execute_command';
const MAX_APPROVAL_INPUT = 2000;

interface IHostCallContext {
  registerHostCallHandler(
    hostId: string,
    handler: (
      method: string,
      args: unknown,
      signal: AbortSignal
    ) => unknown | Promise<unknown>
  ): void;
  unregisterHostCallHandler(hostId: string): void;
}

const kernelCommandTools: JupyterFrontEndPlugin<void> = {
  id: '@jupyter-ai/pi-lite:kernel-command-tools',
  description: 'Expose Jupyter AI commands to JavaScript kernel sessions',
  autoStart: true,
  optional: [IJavaScriptKernelStartupRegistry, IToolRegistry, ITranslator],
  activate: (
    _app,
    startupRegistry: IJavaScriptKernelStartupRegistry | null,
    toolRegistry: IToolRegistry | null,
    translator: ITranslator | null
  ) => {
    if (!startupRegistry || !toolRegistry) {
      return;
    }
    const trans = (translator ?? nullTranslator).load('jupyter_ai_pi_lite');

    const extension: JavaScriptKernel.IStartupExtension = {
      id: '@jupyter-ai/pi-lite:command-tools',
      activate: context => {
        // The published kernel types predate host-call handler methods.
        const host = context as JavaScriptKernel.IRuntimeReadyContext &
          IHostCallContext;
        host.registerHostCallHandler(HOST_ID, (method, args, signal) =>
          dispatch(method, args, signal, toolRegistry, trans)
        );
      },
      deactivate: context => {
        const host = context as JavaScriptKernel.IRuntimeReadyContext &
          IHostCallContext;
        host.unregisterHostCallHandler(HOST_ID);
      }
    };
    startupRegistry.registerStartupExtension(extension);
  }
};

async function dispatch(
  method: string,
  args: unknown,
  signal: AbortSignal,
  registry: IToolRegistry,
  trans: TranslationBundle
): Promise<unknown> {
  throwIfAborted(signal);
  const input = asRecord(args);
  switch (method) {
    case 'commands.discover':
      return runTool(
        DISCOVER_TOOL,
        { query: typeof input.query === 'string' ? input.query : undefined },
        signal,
        registry
      );
    case 'commands.execute': {
      const commandId = requiredString(input.commandId, 'commandId');
      const toolInput = {
        commandId,
        args: input.args === undefined ? {} : asRecord(input.args)
      };
      await approveCommand(commandId, toolInput.args, trans);
      throwIfAborted(signal);
      return runTool(EXECUTE_TOOL, toolInput, signal, registry);
    }
    default:
      throw new Error(`Unsupported Jupyter command bridge method: ${method}`);
  }
}

async function runTool(
  name: string,
  input: unknown,
  signal: AbortSignal,
  registry: IToolRegistry
): Promise<unknown> {
  const tool = registry.get(name);
  if (!tool?.execute) {
    throw new Error(
      `The Jupyter AI command tool "${name}" is unavailable. Enable the Jupyter AI command tools.`
    );
  }
  const parsedInput = await parseToolInput(name, tool, input);
  const output = await tool.execute(parsedInput, {
    toolCallId: `kernel-${name}`,
    messages: [],
    abortSignal: signal,
    context: {}
  });
  if (output && typeof output === 'object' && Symbol.asyncIterator in output) {
    let last: unknown;
    for await (const value of output as AsyncIterable<unknown>) {
      throwIfAborted(signal);
      last = value;
    }
    return last;
  }
  return output;
}

async function approveCommand(
  commandId: string,
  args: Record<string, unknown>,
  trans: TranslationBundle
): Promise<void> {
  const details = JSON.stringify(args, null, 2);
  const result = await showDialog({
    title: trans.__('Allow Pi to execute a JupyterLab command?'),
    body: `${commandId}${details ? `\n\n${details.slice(0, MAX_APPROVAL_INPUT)}${details.length > MAX_APPROVAL_INPUT ? '\n…' : ''}` : ''}`,
    buttons: [
      Dialog.cancelButton(),
      Dialog.okButton({ label: trans.__('Allow') })
    ]
  });
  if (!result.button.accept) {
    throw new Error('The JupyterLab command was not approved');
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Jupyter command arguments must be an object');
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value) {
    throw new Error(`Jupyter command bridge requires ${name}`);
  }
  return value;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason ?? new Error('Jupyter command bridge aborted');
  }
}

export default kernelCommandTools;

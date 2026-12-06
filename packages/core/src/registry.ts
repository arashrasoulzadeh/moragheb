import {
  MoraghebError,
  type ChannelPlugin,
  type SourcePlugin,
} from "@moragheb/plugin-sdk";

export type AnySourcePlugin = SourcePlugin<
  Record<string, unknown>,
  Record<string, unknown>,
  Record<string, unknown>
>;

export type AnyChannelPlugin = ChannelPlugin<
  Record<string, unknown>,
  Record<string, unknown>,
  Record<string, unknown>
>;

export class PluginRegistry {
  private readonly sources = new Map<string, AnySourcePlugin>();
  private readonly channels = new Map<string, AnyChannelPlugin>();

  registerSource<TConn, TSecret, TScope>(
    plugin: SourcePlugin<TConn, TSecret, TScope>,
  ): this {
    const type = plugin.manifest.type;
    if (this.sources.has(type)) {
      throw new MoraghebError(
        "DUPLICATE_PLUGIN",
        `Source plugin '${type}' is already registered`,
      );
    }
    this.sources.set(type, plugin as unknown as AnySourcePlugin);
    return this;
  }

  registerChannel<TConn, TSecret, TScope>(
    plugin: ChannelPlugin<TConn, TSecret, TScope>,
  ): this {
    const type = plugin.manifest.type;
    if (this.channels.has(type)) {
      throw new MoraghebError(
        "DUPLICATE_PLUGIN",
        `Channel plugin '${type}' is already registered`,
      );
    }
    this.channels.set(type, plugin as unknown as AnyChannelPlugin);
    return this;
  }

  getSource(type: string): AnySourcePlugin | undefined {
    return this.sources.get(type);
  }

  getChannel(type: string): AnyChannelPlugin | undefined {
    return this.channels.get(type);
  }

  listSources(): AnySourcePlugin[] {
    return Array.from(this.sources.values());
  }

  listChannels(): AnyChannelPlugin[] {
    return Array.from(this.channels.values());
  }
}

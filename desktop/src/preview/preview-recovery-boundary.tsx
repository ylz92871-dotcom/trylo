import { Component, type ReactNode } from 'react';
import { PreviewFailure } from '../components/preview/PreviewFailure';

/** Keep file observation mounted when a reader fails during initialization. */
export class PreviewRecoveryBoundary extends Component<{
  readonly children: ReactNode;
  readonly onRetry: () => void;
}, { readonly error?: string }> {
  override state: { readonly error?: string } = {};

  static getDerivedStateFromError(error: unknown): { error: string } {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  override render(): ReactNode {
    if (this.state.error === undefined) return this.props.children;
    return <PreviewFailure error={this.state.error}>
      <button type="button" onClick={this.props.onRetry}>重试预览</button>
    </PreviewFailure>;
  }
}

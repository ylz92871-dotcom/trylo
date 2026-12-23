import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { LeftRailToolsPane } from './LeftRailToolsPane'
import { WorkToolsSettings } from './WorkToolsSettings'
import { createToolRiskClassifier } from '../../tooling/tool-risk-classifier'
import catalog from '../../tooling/tool-catalog.generated.json'

afterEach(cleanup)

describe('offline robot design', () => {
  it('finds calibrated motion in the shared sidebar and the settings catalogue without claiming a live runtime', () => {
    for (const entry of [<LeftRailToolsPane />, <LeftRailToolsPane workCad={false} workBrowserDebug={true} />, <WorkToolsSettings />]) {
      const view = render(entry)
      fireEvent.change(screen.getByRole('searchbox', { name: '搜索工具' }), { target: { value: 'fit_joint_delay' } })
      expect(screen.getByText('机械臂设计与验证')).toBeVisible()
      expect(screen.getByText(/离线检查机械臂/)).toBeVisible()
      fireEvent.change(screen.getByRole('searchbox', { name: '搜索工具' }), { target: { value: 'simulate_body' } })
      expect(screen.getByText(/MuJoCo/)).toBeVisible()
      expect(screen.getByText('未检测')).toBeVisible()
      expect(screen.queryByRole('button', { name: '安装 机械臂设计与验证' })).toBeNull()
      view.unmount()
    }
  })

  it('routes only the declared, active offline operations as reads', () => {
    const router = createToolRiskClassifier()
    const body = catalog.packages.find(p => p.id === 'physical-design')!
    expect(body.expectedTools).toContain('review_study')
    expect(body.expectedTools).toEqual(expect.arrayContaining(['simulate_body', 'study_bodies']))
    for (const profileId of ['code.core.v1', 'work.core.v1']) {
      const req = { input: {}, projectRoot: 'D:/project', conversationId: 'c', profileId,
        permissionLevel: 'ask' as const, managedPackageIds: [body.id], toolName: 'mcp__trylo-body__screen_arm' }
      for (const name of body.expectedTools) {
        expect(router.classify({ ...req, toolName: 'mcp__trylo-body__' + name })).toMatchObject({ behavior: 'auto_allow', risk: 'read' })
      }
      expect(router.classify({ ...req, managedPackageIds: [] })).toEqual({ behavior: 'unmanaged' })
      expect(router.classify({ ...req, managedPackageIds: undefined })).toEqual({ behavior: 'unmanaged' })
      expect(router.classify({ ...req, toolName: 'mcp__trylo-body__send_command' })).toMatchObject({ behavior: 'deny' })
    }
  })
})

import { Linking } from 'react-native'
import { showToast } from '@bsv/expo-wallet-toolbox/ui/components/ui/Toast'
import { openStarPage } from '@/components/feedback/github'

jest.mock('@bsv/expo-wallet-toolbox/ui/components/ui/Toast', () => ({ showToast: jest.fn() }))

it('opens the Browser repository without implying a star, and reports a failed handoff', async () => {
  const open = jest.spyOn(Linking, 'openURL').mockResolvedValueOnce(true).mockRejectedValueOnce(new Error())
  await openStarPage('Try again')
  expect(open).toHaveBeenCalledWith('https://github.com/bsv-blockchain/bsv-browser')
  expect(showToast).not.toHaveBeenCalled()
  await openStarPage('Try again')
  expect(showToast).toHaveBeenCalledWith('Try again', { type: 'error' })
  open.mockRestore()
})

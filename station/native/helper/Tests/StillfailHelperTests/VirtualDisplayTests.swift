import CoreGraphics
import Testing
@testable import StillfailHelper

@Test
func aDisplayOfItsOwnIsForASizeTheMacsHasNoModeOf() {
  let modes = [(1800, 1169), (1512, 982), (1352, 878)]
  #expect(!VirtualDisplays.wanted(width: 1512, height: 982, modes: modes))
  #expect(VirtualDisplays.wanted(width: 1366, height: 1024, modes: modes))
  // (a small landscape one too: its short side at least 360, its long side at least 600)
  #expect(VirtualDisplays.wanted(width: 640, height: 480, modes: modes))
  #expect(!VirtualDisplays.wanted(width: 580, height: 400, modes: modes))
  #expect(!VirtualDisplays.wanted(width: 8000, height: 2000, modes: modes))
  #expect(!VirtualDisplays.wanted(width: 1000, height: 5000, modes: modes))
  #expect(VirtualDisplays.wanted(width: 800, height: 600, modes: []))
}

@Test
func itsPixelsAreTwiceItsPoints() {
  let spec = VirtualDisplays.spec(width: 1366, height: 1024)
  #expect(spec.pixelWidth == 2732)
  #expect(spec.pixelHeight == 2048)
  #expect(spec.millimetres.width > 300 && spec.millimetres.width < 330)
}

@Test
func noDisplayOfItsOwnIsShownWhileNoneIsMade() {
  #expect(VirtualDisplays.shared.shown(5) == 5)
  #expect(!VirtualDisplays.shared.owns(5))
}

@Test
func aPhonesSizeIsADisplayOfItsOwnUprightOrTurned() {
  let modes = [(1800, 1169), (1512, 982)]
  #expect(VirtualDisplays.wanted(width: 390, height: 844, modes: modes))
  #expect(VirtualDisplays.wanted(width: 844, height: 390, modes: modes))
  #expect(VirtualDisplays.wanted(width: 430, height: 932, modes: modes))
  #expect(VirtualDisplays.wanted(width: 932, height: 430, modes: modes))
  #expect(VirtualDisplays.wanted(width: 500, height: 1080, modes: modes))
  #expect(VirtualDisplays.fits(width: 360, height: 600))
  #expect(VirtualDisplays.fits(width: 600, height: 360))
  // Too small, square or not, too narrow either way, or larger than any.
  #expect(!VirtualDisplays.wanted(width: 200, height: 200, modes: modes))
  #expect(!VirtualDisplays.wanted(width: 360, height: 360, modes: modes))
  #expect(!VirtualDisplays.wanted(width: 359, height: 800, modes: modes))
  #expect(!VirtualDisplays.wanted(width: 800, height: 359, modes: modes))
  #expect(!VirtualDisplays.wanted(width: 400, height: 599, modes: modes))
  #expect(!VirtualDisplays.wanted(width: 1000, height: 5000, modes: modes))
  #expect(!VirtualDisplays.wanted(width: 8000, height: 2000, modes: modes))
  let spec = VirtualDisplays.spec(width: 390, height: 844)
  #expect(spec.pixelWidth == 780 && spec.pixelHeight == 1688)
  #expect(spec.millimetres.width > 80 && spec.millimetres.width < 100 && spec.millimetres.height > 190 && spec.millimetres.height < 200)
}

@Test
func itsRateIs60Or120() {
  #expect(VirtualDisplays.rate(nil) == 60)
  #expect(VirtualDisplays.rate(60) == 60)
  #expect(VirtualDisplays.rate(120) == 120)
  #expect(VirtualDisplays.rate(90) == 60)
  #expect(VirtualDisplays.rate(240) == 60)
  #expect(VirtualDisplays.rate(.nan) == 60)
}

@Test
func itsOneDisplayTurnsBothWays() {
  // Made upright, the same display takes it turned (and a 1920-point desktop's): its most pixels square.
  let most = VirtualDisplays.most(width: 390, height: 844)
  #expect(most >= VirtualDisplays.spec(width: 844, height: 390).pixelWidth)
  #expect(most >= VirtualDisplays.spec(width: 390, height: 844).pixelHeight)
  #expect(most >= VirtualDisplays.spec(width: 1920, height: 1080).pixelWidth)
  #expect(VirtualDisplays.most(width: 2560, height: 1440) == 5120)
}

// Test spy: reports any input event the page receives to the fixture server. The probe must cause none.
(function () {
  var types = ['click', 'dblclick', 'auxclick', 'contextmenu', 'mousedown', 'mouseup', 'pointerdown', 'pointerup',
    'keydown', 'keyup', 'keypress', 'input', 'change', 'beforeinput', 'wheel', 'touchstart', 'touchend', 'submit'];
  types.forEach(function (t) {
    window.addEventListener(t, function () { navigator.sendBeacon('/__input?type=' + t); }, true);
  });
})();

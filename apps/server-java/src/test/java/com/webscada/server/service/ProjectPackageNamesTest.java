package com.webscada.server.service;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class ProjectPackageNamesTest {

  @Test
  void stripsRepeatedImportSuffixesAndFullwidthParens() {
    assertEquals(
        "演示工程",
        ProjectPackageService.stripRepeatedImportSuffix("演示工程 (导入) (导入) (导入)"));
    assertEquals(
        "演示工程", ProjectPackageService.stripRepeatedImportSuffix("演示工程_(导入)_(导入)"));
    assertEquals("演示工程", ProjectPackageService.stripRepeatedImportSuffix("演示工程（导入）"));
    assertEquals(
        "演示工程", ProjectPackageService.stripRepeatedImportSuffix("  演示工程  (导入)  "));
  }

  @Test
  void doesNotStripImportInTheMiddleOfTheName() {
    assertEquals("待导入方案", ProjectPackageService.stripRepeatedImportSuffix("待导入方案"));
    assertEquals("导入设备清单", ProjectPackageService.stripRepeatedImportSuffix("导入设备清单"));
    assertEquals(
        "演示工程 (导入) 副本",
        ProjectPackageService.stripRepeatedImportSuffix("演示工程 (导入) 副本"));
  }

  @Test
  void resolveImportedNameUsesRequestedAsIsAndStripsOnlyWhenUnspecified() {
    assertEquals(
        "车间A",
        ProjectPackageService.resolveImportedProjectName("车间A", "演示工程 (导入) (导入)"));
    assertEquals(
        "演示工程 (导入)",
        ProjectPackageService.resolveImportedProjectName("演示工程 (导入)", "其它"));
    assertEquals(
        "演示工程",
        ProjectPackageService.resolveImportedProjectName(null, "演示工程 (导入) (导入)"));
    assertEquals("导入工程", ProjectPackageService.resolveImportedProjectName("  ", "  (导入)  "));
  }

  @Test
  void packageFileNameFollowsSafeNameAndKeepsExtension() {
    assertEquals(
        "演示工程_(导入).webscada.zip",
        ProjectPackageService.packageFileName("演示工程 (导入)"));
    assertEquals("foo.webscada.zip", ProjectPackageService.packageFileName("foo.webscada.zip"));
    assertEquals("bar.webscada.zip", ProjectPackageService.packageFileName("bar.zip"));
    assertEquals("project.webscada.zip", ProjectPackageService.packageFileName("   "));
  }
}
